/**
 * Project Board — Apps Script backend
 * Bound web app for the Projects tab.
 *
 * Sheet is the source of truth. The board writes single cells on user action,
 * then re-reads. A 60s poll picks up edits made directly in the sheet.
 *
 * Two hidden helper columns are added on first read:
 *   H  _id    stable UUID per row (survives row insert/delete/sort)
 *   I  _sort  card order within a lane
 *
 * Setup:
 *   1. Extensions > Apps Script on the target spreadsheet
 *   2. Paste this as Code.gs, paste Index.html as an HTML file named "Index"
 *   3. Deploy > New deployment > Web app > Execute as: Me, Access: as needed
 */
var SHEET_ID  = '1yAnIV-9kSs0bNdCszVfXqQInZZMVT9tjtexDld_p3Ek';
var TAB_NAME  = 'Projects';
var LOG_TAB   = 'Work Log';
var HEADER_ROW = 1;
// Work Log columns, 1-indexed. Created automatically on first use.
var LOG = {
  id      : 1,  // A  log entry id
  projId  : 2,  // B  _id of the project, survives row moves
  project : 3,  // C  project name at time of logging, for readability
  user    : 4,  // D  who logged it
  start   : 5,  // E  start timestamp
  end     : 6,  // F  end timestamp, blank while running
  minutes : 7,  // G  duration in minutes, blank while running
  note    : 8,  // H  optional note
  entity  : 9   // I  CT/CTG, stamped from the project at logging time — a plain
                //    value, not a formula, so it survives even if the project's
                //    own entity tag changes or the project is deleted later.
                //    Blank for ad-hoc timers and unlinked-ticket time, same
                //    "leave empty rather than guess" rule as everywhere else.
};
var LOG_HEADERS = ['Log ID', 'Project ID', 'Project', 'User', 'Start', 'End', 'Minutes', 'Note', 'Entity'];
// Requests tab — an append-only running log of updates posted against a
// project ("worked on X, moving to review" / "looks good, next up is Y"),
// meant to replace back-and-forth email as the record of what happened on a
// project and when. Same shape as Work Log: never edited or deleted after
// the fact, only ever appended to, keyed by the project's stable _id so it
// survives the project moving lanes or being renamed.
var REQ_TAB = 'Requests';
var REQ = {
  id      : 1,  // A  entry id
  projId  : 2,  // B  _id of the project, survives row moves
  project : 3,  // C  project name at time of posting, for readability
  user    : 4,  // D  who posted it
  at      : 5,  // E  when it was posted
  note    : 6,  // F  the update itself
  parentId: 7,  // G  blank for a top-level note; set to another entry's own
                //    id when this row is a reply, so it threads under the
                //    note it responds to instead of reading as a second,
                //    unrelated post
  done    : 8,  // H  timestamp an entry was marked resolved, blank = open.
                //    The one deliberate exception to "Requests is
                //    append-only" below — see pb_setRequestDone.
  doneBy  : 9,  // I  who marked it done
  images  : 10, // J  JSON array of {id,url,viewUrl,name} — images live in
                //    Drive, not the cell; this just points at them. Blank
                //    for the (still typical) text-only entry.
  priority: 11, // K  single-letter code (E/1/2/3), blank = none. Only ever
                //    set on a top-level entry — replies don't carry one.
                //    Drives nothing but display order in the board's nudge
                //    panel (see readOpenRequests_); no lane concept the way
                //    project/ticket priority has, so no Parking Lot code
                //    here — see pb_setRequestPriority.
  editedAt: 12, // L  timestamp of the entry's last edit, blank = never
                //    edited. The second deliberate exception to "Requests
                //    is append-only" (the first is Done, column H) — see
                //    pb_editRequest. No prior text is kept anywhere; this
                //    is only a "this was changed" marker for the UI's
                //    "(edited)" tag, not an edit history.
  ackAt   : 13, // M  timestamp the entry's own author last acknowledged
                //    activity on it, blank = not yet seen. Only ever set by
                //    pb_ackRequest/pb_ackAllRequests, and covers two things,
                //    not just one: the entry being marked done (see
                //    readMyDoneRequests_), and someone other than the author
                //    replying to a top-level entry the author started (see
                //    readMyReplyNotifications_). Both read this same column
                //    as their watermark rather than getting one each, so a
                //    single ack (opening the thread from the bell) clears
                //    whichever of the two is showing for that entry. The
                //    third exception to "Requests is append-only", same
                //    shape as Done/Edited At: never touches what anyone
                //    wrote, just a personal "I've seen this" marker.
  type    : 14  // N  blank = an ordinary request; 'note' = a plain note
                //    for the project's history (see pb_addRequest, asNote).
                //    A note is not a request: it has no Done/Reopen state
                //    and never joins the open-requests list or anyone's
                //    bell for being resolved.
};
// Only these accounts may save a Request as a plain note (pb_addRequest,
// asNote). Everyone else only ever has "Post", so a request can't be hidden
// by an accidental "Post as note". Keep in sync with NOTE_POSTERS in
// Index.html, which only decides whether the button is shown.
var NOTE_POSTERS = ['cttechsupportdev@gmail.com', 'goldplants4u@gmail.com'];
// Where the automatic Emergency alert goes (see sendEmergencyMail_).
var EMERGENCY_TO = 'cttechsupportdev@gmail.com';
var REQ_HEADERS = ['Entry ID', 'Project ID', 'Project', 'User', 'At', 'Note', 'Parent ID', 'Done At', 'Done By', 'Images', 'Priority', 'Edited At', 'Ack At', 'Type'];
// Request images are stored as Drive files, not sheet cells — a cell can't
// hold binary data, and base64 text would blow past Sheets' per-cell
// character limit almost immediately for anything but a tiny thumbnail.
// The folder id is cached in script properties (same pattern as the hourly
// rate below) so repeat uploads don't have to search Drive every time.
var IMAGES_FOLDER_KEY  = 'pb_images_folder_id';
var IMAGES_FOLDER_NAME = 'Tech Projects - Activity Images';
// The hourly rate is a single board-wide setting. It lives in script
// properties rather than in a cell, so a stray sort or column insert on any
// tab can't scramble it.
var RATE_KEY     = 'pb_hourly_rate';
var DEFAULT_RATE = 0;
// Who sees the hourly rate and the calculation. Everyone else only gets the
// dollar amount spent, worked out here (p.spent, whole dollars), never the rate.
var RATE_VIEWERS = ['goldplants4u@gmail.com', 'cttechsupportdev@gmail.com', 'andrejsuske@yahoo.com'];
// Who may change it.
var RATE_ADMINS  = ['goldplants4u@gmail.com'];
// Visible columns, 1-indexed, matching the Projects tab layout.
var CX = {
  project  : 1,  // A
  entity   : 2,  // B  CT / CTG
  status   : 3,  // C
  priority : 4,  // D
  link     : 5,  // E
  owner    : 6,  // F
  notes    : 7,  // G
  andrej   : 8,  // H
  id       : 9,  // I  hidden
  sort     : 10, // J  hidden
  talk     : 11, // K  hidden — comma-separated emails who flagged this
  collaborators : 12, // L  comma/semicolon/newline-separated emails who get
                       //    pinged (via the notification bell) on this
                       //    project's Requests activity, status moves, and
                       //    priority changes — see readMyCollabNotifications_
                       //    and stampProjectEvent_. Visible and hand-editable
                       //    like Owner, not a hidden helper column.
  lastEventAt   : 13, // M  hidden — timestamp of the most recent notifiable
                       //    event on this project. Overwritten, not
                       //    appended — like REQ.ackAt, this is a "what's the
                       //    latest" marker, not a log; only ever read by
                       //    readMyCollabNotifications_.
  lastEventBy   : 14, // N  hidden — who caused that event, so that person
                       //    isn't pinged about their own change.
  lastEventDesc : 15, // O  hidden — one line describing what happened
                       //    (a request's note text, or a synthesized
                       //    "Status changed to X" / "Priority changed to X"),
                       //    shown as the notification's preview text.
  moreLinks     : 16  // P  hidden — extra links for the project card, a JSON
                       //    list [{url,label}]. The Link column (E) stays
                       //    link number 1; these are the 2nd, 3rd, ...
};
var COLLAB_HEADER = 'Collaborators';
// Allowed values for the CT / CTG column. Blank is also fine.
var ENTITIES = ['CT', 'CTG'];
var ID_HEADER   = '_id';
var SORT_HEADER = '_sort';
var TALK_HEADER = '_talk';
// Lane order, left to right. "" is the no-status pool lane. "Tech Support" is
// a special lane fed from the Tech Support tab, not from the Projects tab.
var LANES = ['', 'Review', 'Working on', 'Tech Support', 'Open', 'Wait', 'Done'];
// The "Wait" lane doubles as the Parking Lot — same underlying Status value
// ("Wait"), just shown as "Parking Lot" in Index.html. Reusing the existing
// lane rather than adding a new one keeps LANES (and every place that
// iterates it) unchanged. Setting a card's priority to Parking Lot always
// drops it into this lane — see pb_setField / pb_addProject.
var PARKING_LOT_LANE     = 'Wait';
var PARKING_LOT_PRIORITY = 'P';
// The Tech Support lane is read-only in the sense that its cards can't be
// dragged to another lane — a ticket is either done or not.
var TS_LANE = 'Tech Support';
// Tech Support tab layout. Kept in step with Mail.gs, which owns most of it;
// the board only adds and reads the Priority column.
var TSB = {
  received : 1,   // A
  from     : 2,   // B
  email    : 3,   // C
  subject  : 4,   // D
  message  : 5,   // E
  link     : 6,   // F  Google link extracted from the mail
  open     : 7,   // G
  notes    : 8,   // H
  minutes  : 9,   // I  hand-typed elsewhere; not used by the board
  done     : 10,  // J  checkbox
  doneAt   : 11,  // K
  msgId    : 12,  // L  hidden
  priority : 13,  // M  added and owned by the board
  owner    : 14,  // N  added and owned by the board
  projName : 15,  // O  added and owned by the board — readable copy of the linked project's name
  projId   : 16   // P  hidden — the linked project's stable _id, what the app actually keys on
};
var TS_TAB_NAME      = 'Tech Support';
var TS_PRIO_HEADER   = 'Priority';
var TS_OWNER_HEADER  = 'Owner';
var TS_PROJECT_HEADER  = 'Project';
var TS_PROJID_HEADER   = '_projId';
// Archived projects keep living in the Projects tab with this status, but get
// no lane on the board — they're reachable only through the archive panel.
var ARCHIVED = 'Archived';
// Fields the board is allowed to write, mapped to their column.
var EDITABLE = {
  entity   : CX.entity,
  status   : CX.status,
  priority : CX.priority,
  link     : CX.link,
  owner    : CX.owner,
  notes    : CX.notes,
  andrej   : CX.andrej,
  project  : CX.project,
  collaborators : CX.collaborators
};
/* ---------------------------------------------------------------- plumbing */
function doGet() {
  // Version 86: the board lives on GitHub Pages. The old link forwards there.
  // (The old page is not served any more: it would run as the owner account.)
  return HtmlService.createHtmlOutput(
    '<!doctype html><html><head><base target="_top"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Tech Projects</title></head><body style="font-family:sans-serif;padding:24px">' +
    '<p>The Tech Projects board has moved. <a href="' + PAGES_URL + '" target="_top">Open the board</a></p>' +
    '<script>window.top.location.replace(' + JSON.stringify(PAGES_URL) + ');</script></body></html>')
    .setTitle('Tech Projects')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
// Speed: one open spreadsheet per run, and (only while the board is being
// read) one read of the Requests tab shared by all the readers.
var SS_ = null;
function ss_() {
  if (!SS_) SS_ = SpreadsheetApp.openById(SHEET_ID);
  return SS_;
}
var REQ_CACHE_ON_ = false;
var REQ_CACHE_ = null;
var PROJ_CACHE_ = null;
var SEEN_CACHE_ = null;
function reqVals_(sh, last) {
  if (REQ_CACHE_) return REQ_CACHE_;
  var v = sh.getRange(2, 1, last - 1, REQ_HEADERS.length).getValues();
  if (REQ_CACHE_ON_) REQ_CACHE_ = v;
  return v;
}
// Dates go into cells as text in the spreadsheet's own time zone; Sheets turns
// that into a real date. (Writing a JavaScript Date object straight into a cell
// is currently silently dropped, which left Done At / At / start times empty.)
var CELL_TZ_ = '';
function cellTime_(d) {
  if (!CELL_TZ_) CELL_TZ_ = ss_().getSpreadsheetTimeZone();
  return Utilities.formatDate(d || new Date(), CELL_TZ_, 'yyyy-MM-dd HH:mm:ss');
}
function sheet_() {
  var ss = ss_();
  var sh = ss.getSheetByName(TAB_NAME);
  if (!sh) throw new Error('No tab named "' + TAB_NAME + '" in that spreadsheet.');
  return sh;
}
/* ------------------------------------------------------ fast board reading
 * Loading the board (page open, 60 s refresh) reads eight tabs. One by one
 * through SpreadsheetApp that takes seconds; here they come in ONE Sheets API
 * call, and nothing is locked, so readers do not wait for each other.
 * apiBook_ looks like the spreadsheet to the normal readers, but it can only be
 * read: when something has to be written (a new row needs its id, a new person,
 * a missing tab) or anything goes wrong, an error is raised and pb_getBoard does
 * it the normal, locked way. Saves always use the normal way.
 */
var FAST_ = false;
// Tab (lower case): last column, and the columns that hold a date and time.
var FAST_TABS = {
  'projects'     : { to: 'P', dates: [CX.lastEventAt] },
  'requests'     : { to: 'N', dates: [REQ.at, REQ.done, REQ.editedAt, REQ.ackAt] },
  'work log'     : { to: 'I', dates: [LOG.start, LOG.end] },
  'tech support' : { to: 'P', dates: [TSB.received, TSB.doneAt] },
  'dd table'     : { to: 'A', dates: [] },
  'done notices' : { to: 'K', dates: [9, 10] },
  'collab acks'  : { to: 'C', dates: [3] },
  'email aliases': { to: 'B', dates: [] },
  'milestones'   : { to: 'J', dates: [7, 8] }
};
function apiBook_() {
  // Which tabs exist, and the sheet's time zone: remembered for 10 minutes.
  var cache = CacheService.getScriptCache(), info = null;
  try { info = JSON.parse(cache.get('book_info') || 'null'); } catch (e) {}
  if (!info) {
    var m = Sheets.Spreadsheets.get(SHEET_ID, { fields: 'properties(timeZone),sheets(properties(title))' });
    info = { tz: m.properties.timeZone, tabs: m.sheets.map(function (x) { return x.properties.title; }) };
    cache.put('book_info', JSON.stringify(info), 600);
  }
  CELL_TZ_ = info.tz;
  var names = info.tabs.filter(function (t) { return FAST_TABS[t.toLowerCase()]; });
  var res = Sheets.Spreadsheets.Values.batchGet(SHEET_ID, {
    ranges: names.map(function (t) { return "'" + t.replace(/'/g, "''") + "'!A:" + FAST_TABS[t.toLowerCase()].to; }),
    valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER'
  }).valueRanges;
  var toDate = serialToDate_(info.tz);
  var sheets = {};
  names.forEach(function (t, i) {
    var key = t.toLowerCase(), rows = res[i].values || [];
    rows.forEach(function (r, k) {
      if (k) FAST_TABS[key].dates.forEach(function (c) { if (typeof r[c - 1] === 'number') r[c - 1] = toDate(r[c - 1]); });
    });
    while (rows.length && rows[rows.length - 1].every(function (v) { return v === ''; })) rows.pop();
    sheets[key] = apiSheet_(t, rows);
  });
  return {
    getSheetByName: function (n) { return sheets[String(n).toLowerCase()] || null; },
    getSpreadsheetTimeZone: function () { return info.tz; }
  };
}
/** A read-only stand-in for one tab. Anything but reading is an error. */
function apiSheet_(title, rows) {
  return {
    title: title,
    getLastRow: function () { return rows.length; },
    getRange: function (r, c, nr, nc) {
      nr = nr || 1; nc = nc || 1;
      function vals() {
        var out = [];
        for (var i = 0; i < nr; i++) {
          var src = rows[r - 1 + i] || [], line = [];
          for (var j = 0; j < nc; j++) { var v = src[c - 1 + j]; line.push(v === undefined || v === null ? '' : v); }
          out.push(line);
        }
        return out;
      }
      return { getValues: vals, getValue: function () { return vals()[0][0]; } };
    }
  };
}
/** Sheets keeps a time as days since 1899-12-30 in the sheet's own time zone. */
function serialToDate_(tz) {
  var perDay = {};
  function offset(ms) {
    var z = Utilities.formatDate(new Date(ms), tz, 'Z');            // e.g. +0100
    return (z.charAt(0) === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(3, 5))) * 60000;
  }
  function dayOffset(day) {
    if (perDay[day] === undefined) perDay[day] = offset(day * 86400000);
    return perDay[day];
  }
  return function (serial) {
    var ms = Math.round((serial - 25569) * 86400000);           // as if the clock time were UTC
    var day = Math.floor(ms / 86400000);
    var a = dayOffset(day - 1), b = dayOffset(day + 2);
    if (a === b) return new Date(ms - a);
    return new Date(ms - offset(ms - offset(ms - a)));              // around a clock change
  };
}
/** Link cells for the fast way: [{url, text}] per row. The slow part (smart chips) is remembered while the cells stay the same. */
function fastLinkCells_() {
  var f = Sheets.Spreadsheets.Values.batchGet(SHEET_ID, {
    ranges: [TAB_NAME + '!' + colLetter_(CX.link) + ':' + colLetter_(CX.link), TS_TAB_NAME + '!F:G'], valueRenderOption: 'FORMULA'
  }).valueRanges;
  var cells = f[0].values || [];
  var key = 'links_' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(cells)));
  var cache = CacheService.getScriptCache(), rows = null;
  try { rows = JSON.parse(cache.get(key) || 'null'); } catch (e) {}
  if (!rows) {
    var a1 = TAB_NAME + '!' + colLetter_(CX.link) + '1:' + colLetter_(CX.link) + Math.max(1, cells.length);
    var d = Sheets.Spreadsheets.get(SHEET_ID, { ranges: [a1],
      fields: 'sheets.data.rowData.values(formattedValue,hyperlink,chipRuns(chip(richLinkProperties(uri))),textFormatRuns(format(link(uri))))' });
    var data = (d.sheets && d.sheets[0] && d.sheets[0].data && d.sheets[0].data[0] && d.sheets[0].data[0].rowData) || [];
    rows = data.map(function (x) {
      var v = (x && x.values && x.values[0]) || {}, url = '';
      (v.chipRuns || []).forEach(function (r) { if (!url) url = (r.chip && r.chip.richLinkProperties && r.chip.richLinkProperties.uri) || ''; });
      if (!url) url = v.hyperlink || '';
      (v.textFormatRuns || []).forEach(function (r) { if (!url) url = (r.format && r.format.link && r.format.link.uri) || ''; });
      var t = str_(v.formattedValue);
      if (!url && /^https?:\/\/\S+$/i.test(t)) url = t;
      return [url, t];
    });
    try { cache.put(key, JSON.stringify(rows), 600); } catch (e2) {}
  }
  return { projects: rows, tickets: f[1].values || [] };
}
var FAST_LINKS_ = null;
/** Run a read-only function on the fast copy of the sheet. Leaves no trace, whatever happens. */
function fastRead_(fn) {
  var keep = { ss: SS_, memo: MEMO_, done: HELPERS_DONE_ };
  try {
    SS_ = apiBook_(); MEMO_ = {}; FAST_ = true; FAST_LINKS_ = null;
    return fn();
  } finally {
    SS_ = keep.ss; MEMO_ = keep.memo; HELPERS_DONE_ = keep.done; FAST_ = false; FAST_LINKS_ = null;
    REQ_CACHE_ON_ = false; REQ_CACHE_ = null; PROJ_CACHE_ = null; SEEN_CACHE_ = null;
  }
}
/** What the page calls to load or refresh the board (see apiRpc_). */
function loadBoard_() {
  try {
    return fastRead_(function () { REQ_CACHE_ON_ = true; return boardRead_(); });
  } catch (e) {
    console.log('Board read the normal way: ' + (e && e.message || e));
    return pb_getBoard();
  }
}
function lock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}
/** Always starts with a letter: an id like "1234567e89012345" would be turned into a number by Sheets. */
function uuid_() {
  return letterId_(Utilities.getUuid().replace(/-/g, '').slice(0, 16));
}
function letterId_(s) { return /^\d/.test(s) ? 'a' + s.slice(1) : s; }
/**
 * Typed text for a cell. Sheets would turn "=..." or "+..." into a formula and
 * "1/2" or "0012" into a date or number; a leading apostrophe (which Sheets
 * does not show or return) keeps it exactly as typed.
 */
function cellText_(v) {
  var s = str_(v);
  return /^[=+\-@'.$(%\d]/.test(s) || /^(true|false)$/i.test(s) ? "'" + s : s;
}
/** A web address, "www.site.com" gets https:// in front; '' when it is not one. */
function webUrl_(v) {
  var s = str_(v);
  if (/^https?:\/\/\S+$/i.test(s)) return s;
  return /^[\w\-]+(\.[\w\-]+)*\.[a-z]{2,}([\/?#:]\S*)?$/i.test(s) ? 'https://' + s : '';
}
/** True once an hour per name: for set-up checks that need not run on every read. */
function onceAnHour_(name) {
  try {
    var c = CacheService.getScriptCache();
    if (c.get('setup_' + name)) return false;
    c.put('setup_' + name, '1', 3600);
  } catch (e) {}
  return true;
}
/**
 * Id for a new row. The board sends its own id with everything it adds, and
 * sends the SAME id again when it is not sure the first try arrived (reload,
 * dropped connection). Each add function first looks for that id, so the same
 * thing is never added twice. Anything else gets a fresh id.
 */
function newRowId_(req) {
  var s = req && req.newId;
  return typeof s === 'string' && /^[a-f0-9]{24}$/.test(s) ? letterId_(s) : uuid_();
}
/**
 * Write one new row. If anything fails half way, the row is emptied again, so
 * the next try does not find a half-saved row and take it for a finished one.
 */
function addRow_(sh, row, fn) {
  try { fn(); SpreadsheetApp.flush(); }
  catch (e) {
    try { sh.getRange(row, 1, 1, sh.getLastColumn()).clearContent(); SpreadsheetApp.flush(); } catch (e2) {}
    throw e;
  }
}
function str_(v) {
  return String(v === null || v === undefined ? '' : v).trim();
}
/**
 * Split a combined owner cell into individual names, e.g. "Chelsey / Andrej",
 * "Anna, Dayna", or "Dayna & Anna" all become ["Chelsey","Andrej"] /
 * ["Anna","Dayna"] / ["Dayna","Anna"]. Used only to build the owner filter's
 * list of people and to test a filter match — the cell itself is never
 * rewritten, so the sheet keeps showing "Chelsey / Andrej" as typed.
 */
function splitOwners_(v) {
  return str_(v).split(/\s*[\/,&]\s*|\s+and\s+/i)
                .map(function (s) { return s.trim(); })
                .filter(function (s) { return s; });
}
/**
 * Split a Collaborators cell into individual email addresses. Deliberately
 * dumber than splitOwners_ — just comma/semicolon/whitespace/newline, not
 * "/"/"&"/"and" — since those characters could legitimately show up in an
 * email's local part or a name pasted alongside one, and there's no display
 * name here to worry about splitting sensibly, just a list of addresses.
 * Lower-cased for matching against userEmail_(), which Google always returns
 * lower-case, but a typed-in cell might not be.  No format validation — this
 * is meant to be typed in by hand like Owner already is, not verified.
 */
function splitEmails_(v) {
  return str_(v).split(/[\s,;]+/)
                .map(function (s) { return s.trim().toLowerCase(); })
                .filter(function (s) { return s; });
}
/** Friendly name for a Status/lane value, for use in notification text. */
function laneLabel_(status) {
  var s = str_(status);
  if (s === PARKING_LOT_LANE) return 'Parking Lot';
  return s || 'No status';
}
/** Friendly name for a Priority code, for use in notification text. */
function priorityLabel_(v) {
  var s = str_(v).toUpperCase();
  if (s === 'E') return 'Emergency';
  if (s === PARKING_LOT_PRIORITY) return 'Parking Lot';
  return s || 'no priority';
}
/* --------------------------------------------------- hidden helper columns */
/**
 * Make sure H/_id and I/_sort exist, are headed, and are hidden. Also
 * ensures the newer Collaborators/event-tracking columns (L-O) exist — see
 * CX.collaborators and friends. Cheap no-op once set up.
 */
var HELPERS_DONE_ = false;
var MEMO_ = {};
function reqLast_(sh) {
  if (REQ_CACHE_ON_ && MEMO_.reqLast) return MEMO_.reqLast;
  var n = sh.getLastRow();
  if (REQ_CACHE_ON_) MEMO_.reqLast = n;
  return n;
}
function ensureHelperColumns_(sh) {
  if (FAST_) return;
  if (HELPERS_DONE_) return;
  HELPERS_DONE_ = true;
  if (sh.getMaxColumns() >= CX.moreLinks && !onceAnHour_('projects')) return;
  var need = Math.max(CX.moreLinks, sh.getLastColumn());
  if (sh.getMaxColumns() < need) {
    sh.insertColumnsAfter(sh.getMaxColumns(), need - sh.getMaxColumns());
  }
  var idHead   = str_(sh.getRange(HEADER_ROW, CX.id).getValue());
  var sortHead = str_(sh.getRange(HEADER_ROW, CX.sort).getValue());
  var talkHead = str_(sh.getRange(HEADER_ROW, CX.talk).getValue());
  if (idHead !== ID_HEADER)     sh.getRange(HEADER_ROW, CX.id).setValue(ID_HEADER);
  if (sortHead !== SORT_HEADER) sh.getRange(HEADER_ROW, CX.sort).setValue(SORT_HEADER);
  if (talkHead !== TALK_HEADER) sh.getRange(HEADER_ROW, CX.talk).setValue(TALK_HEADER);
  sh.hideColumns(CX.id);
  sh.hideColumns(CX.sort);
  sh.hideColumns(CX.talk);
  ensureTsHeader_(sh, CX.collaborators, COLLAB_HEADER);
  ensureTsHeader_(sh, CX.lastEventAt, '_lastEventAt');
  ensureTsHeader_(sh, CX.lastEventBy, '_lastEventBy');
  ensureTsHeader_(sh, CX.lastEventDesc, '_lastEventDesc');
  ensureTsHeader_(sh, CX.moreLinks, '_moreLinks');
  sh.hideColumns(CX.moreLinks);
  sh.hideColumns(CX.lastEventAt);
  sh.hideColumns(CX.lastEventBy);
  sh.hideColumns(CX.lastEventDesc);
}
/**
 * Record the most recent notifiable event on a project row — a request or
 * reply posted, a request marked done, a status move, or a priority change
 * (the four events collaborators care about; see readMyCollabNotifications_
 * for why these four and not literally every field). Overwrites rather than
 * appends, same "latest marker, not a log" shape as REQ.ackAt — only the
 * single most recent event matters for "has something happened since this
 * collaborator last looked". Callers already have `sh`/`row` resolved for
 * their own write, so this just takes them directly rather than re-resolving
 * the project by id.
 */
function stampProjectEvent_(sh, row, byWhom, desc) {
  sh.getRange(row, CX.lastEventAt).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
  sh.getRange(row, CX.lastEventBy).setValue(byWhom || 'unknown');
  sh.getRange(row, CX.lastEventDesc).setValue(cellText_(desc));
}
/**
 * Stamp a UUID on any row that has a project name but no id.
 * Returns the full id column values so the caller can reuse them.
 */
function stampIds_(sh, lastRow) {
  if (lastRow <= HEADER_ROW) return [];
  var n     = lastRow - HEADER_ROW;
  var range = sh.getRange(HEADER_ROW + 1, CX.id, n, 1);
  var ids   = range.getValues();
  var names = sh.getRange(HEADER_ROW + 1, CX.project, n, 1).getValues();
  var dirty = false;
  var seen = {};
  for (var i = 0; i < n; i++) {
    // A row copied in the sheet brings its hidden id along: the lower one is
    // the copy and gets its own id, so changes to it do not go to the original.
    var idNow = str_(ids[i][0]);
    if (idNow && seen[idNow]) ids[i][0] = '';
    if (idNow) seen[idNow] = true;
    var hasName = str_(names[i][0]) !== '';
    var hasId   = str_(ids[i][0])   !== '';
    if (hasName && !hasId) { ids[i][0] = uuid_(); dirty = true; }
    if (!hasName && (hasId || idNow)) { ids[i][0] = ''; dirty = true; }
  }
  if (dirty) range.setValues(ids);
  return ids;
}
/* ------------------------------------------------------------------ readers */
/**
 * Full board read. Called on load and by the 60s poll.
 */
/**
 * The text a ticket becomes when it is added to a project as a request.
 * Built the same way when posting and when checking "already added", so the
 * two always agree.
 */
function ticketRequestNote_(from, email, subject, message) {
  var who = str_(from) || str_(email) || 'unknown';
  var msg = str_(message);
  if (msg.length > 3000) msg = msg.slice(0, 3000) + '…';
  return 'Ticket from ' + who + ': ' + (str_(subject) || '(no subject)') + (msg ? '\n\n' + msg : '');
}
/** Set of "projectId|note" for every request that was added from a ticket. */
function readTicketRequestSet_() {
  var out = {};
  var sh = reqSheet_();
  var last = reqLast_(sh);
  if (last < 2) return out;
  var vals = reqVals_(sh, last);
  for (var i = 0; i < vals.length; i++) {
    var note = str_(vals[i][REQ.note - 1]);
    if (note.indexOf('Ticket from ') === 0) out[str_(vals[i][REQ.projId - 1]) + '|' + note] = true;
  }
  return out;
}
/* ------------------------------------------------------------ milestones */
// Milestones: the steps of a project, one row per step. The tab is created the
// first time someone adds a step; until then the board shows nothing about
// milestones. Only admins (NOTE_POSTERS) and the project's collaborators can
// add, tick, edit or remove steps; everyone else just sees them.
var MS_TAB = 'Milestones';
var MS_HEADERS = ['Milestone ID', 'Project ID', 'Project', 'Order', 'Milestone', 'Done', 'Done At', 'Due', 'Note', 'Added By'];
var MS = { id: 1, projId: 2, project: 3, order: 4, name: 5, done: 6, doneAt: 7, due: 8, note: 9, by: 10 };
/** First data row of the Milestones tab: the row after the 'Milestone ID' header (top 10 rows), else 5. */
function msFirstRow_(sh) {
  var top = sh.getRange(1, 1, Math.min(10, Math.max(1, sh.getLastRow())), 1).getValues();
  for (var i = 0; i < top.length; i++) {
    if (str_(top[i][0]) === MS_HEADERS[0]) return i + 2;
  }
  return 5;
}
/** The Milestones tab, created with notes rows and a plain bold header if missing. */
function msSheet_() {
  var ss = ss_();
  var sh = ss.getSheetByName(MS_TAB);
  if (!sh || sh.getLastRow() === 0) {
    if (!sh) sh = ss.insertSheet(MS_TAB);
    CacheService.getScriptCache().remove('book_info');
    sh.getRange(1, 1, 3, 1).setValues([
      ['Milestones: the steps of a project, one row per step. The board writes a row when someone clicks "Add milestone" in a project window.'],
      ['Tick Done when a step is finished; Order sets the sequence (1, 2, 3...). Due is optional (yyyy-mm-dd) and Note is a short line, e.g. what could go wrong.'],
      ['Do not move columns or the header row: the board reads them by position. Delete a row to remove a step.']
    ]);
    sh.getRange(4, 1, 1, MS_HEADERS.length).setValues([MS_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(4);
    sh.setColumnWidth(MS.name, 260);
    sh.setColumnWidth(MS.note, 320);
    var rows = Math.max(1, sh.getMaxRows() - 4);
    sh.getRange(5, MS.doneAt, rows, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(5, MS.due, rows, 1).setNumberFormat('yyyy-mm-dd');
  }
  return sh;
}
/** All milestones keyed by project id, in order. Never creates the tab. */
function readMilestones_() {
  var out = {};
  var sh = ss_().getSheetByName(MS_TAB);
  if (!sh) return out;
  var first = msFirstRow_(sh);
  var last = sh.getLastRow();
  if (last < first) return out;
  if (!CELL_TZ_) CELL_TZ_ = ss_().getSpreadsheetTimeZone();
  var vals = sh.getRange(first, 1, last - first + 1, MS_HEADERS.length).getValues();
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var pid = str_(r[MS.projId - 1]);
    var name = str_(r[MS.name - 1]);
    if (!pid || !name) continue;
    var due = r[MS.due - 1];
    (out[pid] = out[pid] || []).push({
      id    : str_(r[MS.id - 1]),
      name  : name,
      done  : r[MS.done - 1] === true,
      due   : due instanceof Date ? Utilities.formatDate(due, CELL_TZ_, 'yyyy-MM-dd') : '',
      note  : str_(r[MS.note - 1]),
      order : Number(r[MS.order - 1]) || 0,
      idx   : i
    });
  }
  Object.keys(out).forEach(function (k) {
    out[k].sort(function (a, b) { return (a.order - b.order) || (a.idx - b.idx); });
  });
  return out;
}
/** Top-level requests per project: how many in total and how many done, for the card summary. */
function readRequestStats_() {
  var out = {};
  var sh = reqSheet_();
  var last = reqLast_(sh);
  if (last < 2) return out;
  var vals = reqVals_(sh, last);
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var pid = str_(r[REQ.projId - 1]);
    if (!pid || pid.indexOf('ts:') === 0) continue;
    if (str_(r[REQ.parentId - 1])) continue;
    if (str_(r[REQ.type - 1]) === 'note') continue;
    var s = out[pid] || (out[pid] = { total: 0, done: 0 });
    s.total++;
    if (r[REQ.done - 1] instanceof Date) s.done++;
  }
  return out;
}
/** Admins, and anyone listed as a collaborator on the project. */
function canEditMilestones_(projId, me) {
  me = str_(me).toLowerCase();
  if (!me) return false;
  if (NOTE_POSTERS.indexOf(me) >= 0) return true;
  var psh = sheet_();
  var row = rowOfId_(psh, projId);
  if (!row) return false;
  return splitEmails_(psh.getRange(row, CX.collaborators).getValue()).indexOf(me) !== -1;
}
/** Row of a milestone id on the Milestones tab, or 0. */
function msRowOfId_(sh, id) {
  var first = msFirstRow_(sh);
  var last = sh.getLastRow();
  if (last < first) return 0;
  var ids = sh.getRange(first, MS.id, last - first + 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (str_(ids[i][0]) === id) return first + i;
  }
  return 0;
}
/** Accepts yyyy-mm-dd or blank; anything else is ignored. */
function msDue_(v) {
  var s = str_(v);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}
/**
 * Add a milestone to a project.
 * @param {{projId:string, name:string, due:string, note:string}} req
 */
function pb_addMilestone(req) {
  return lock_(function () {
    var projId = str_(req && req.projId);
    var name = str_(req && req.name);
    if (!projId) throw new Error('Missing project.');
    if (!name) throw new Error('The milestone needs a name.');
    var newId = newRowId_(req);
    var had = ss_().getSheetByName(MS_TAB);
    if (had && msRowOfId_(had, newId)) return pb_getBoard();      // already added
    var me = userEmail_();
    if (!canEditMilestones_(projId, me)) throw new Error('Only the project collaborators and admins can add milestones.');
    var psh = sheet_();
    var prow = rowOfId_(psh, projId);
    if (!prow) throw new Error('That project is no longer in the sheet.');
    var pname = str_(psh.getRange(prow, CX.project).getValue());
    var sh = msSheet_();
    var first = msFirstRow_(sh);
    var last = sh.getLastRow();
    var maxOrder = 0;
    if (last >= first) {
      var v = sh.getRange(first, 1, last - first + 1, MS.order).getValues();
      for (var i = 0; i < v.length; i++) {
        if (str_(v[i][MS.projId - 1]) === projId) maxOrder = Math.max(maxOrder, Number(v[i][MS.order - 1]) || 0);
      }
    }
    var row = Math.max(last + 1, first);
    sh.getRange(row, MS.projId).setValue(projId);
    sh.getRange(row, MS.project).setValue(cellText_(pname));
    sh.getRange(row, MS.order).setValue(maxOrder + 1);
    sh.getRange(row, MS.name).setValue(cellText_(name));
    sh.getRange(row, MS.done).insertCheckboxes().setValue(false);
    var due = msDue_(req.due);
    if (due) sh.getRange(row, MS.due).setValue(due).setNumberFormat('yyyy-mm-dd');
    sh.getRange(row, MS.note).setValue(cellText_(req.note));
    sh.getRange(row, MS.by).setValue(me || '');
    sh.getRange(row, MS.id).setValue(newId);                      // last: this marks the row as complete
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Change a milestone: any of name, done, due, note.
 * @param {{id:string, name:string, done:boolean, due:string, note:string}} req
 */
function pb_updateMilestone(req) {
  return lock_(function () {
    var id = str_(req && req.id);
    if (!id) throw new Error('Missing milestone.');
    var sh = ss_().getSheetByName(MS_TAB);
    var row = sh ? msRowOfId_(sh, id) : 0;
    if (!row) throw new Error('That milestone is no longer in the Milestones tab.');
    var me = userEmail_();
    if (!canEditMilestones_(str_(sh.getRange(row, MS.projId).getValue()), me)) {
      throw new Error('Only the project collaborators and admins can change milestones.');
    }
    if (req.name !== undefined) {
      var nm = str_(req.name);
      if (!nm) throw new Error('The milestone needs a name.');
      sh.getRange(row, MS.name).setValue(cellText_(nm));
    }
    if (req.done !== undefined) {
      var d = req.done === true;
      sh.getRange(row, MS.done).insertCheckboxes().setValue(d);
      if (d) sh.getRange(row, MS.doneAt).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
      else sh.getRange(row, MS.doneAt).clearContent();
    }
    if (req.due !== undefined) {
      var due = msDue_(req.due);
      if (due) sh.getRange(row, MS.due).setValue(due).setNumberFormat('yyyy-mm-dd');
      else sh.getRange(row, MS.due).clearContent();
    }
    if (req.note !== undefined) sh.getRange(row, MS.note).setValue(cellText_(req.note));
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Remove a milestone (deletes its row on the Milestones tab).
 * @param {{id:string}} req
 */
function pb_removeMilestone(req) {
  return lock_(function () {
    var id = str_(req && req.id);
    if (!id) throw new Error('Missing milestone.');
    var sh = ss_().getSheetByName(MS_TAB);
    var row = sh ? msRowOfId_(sh, id) : 0;
    if (!row) return pb_getBoard();
    var me = userEmail_();
    if (!canEditMilestones_(str_(sh.getRange(row, MS.projId).getValue()), me)) {
      throw new Error('Only the project collaborators and admins can remove milestones.');
    }
    deleteRequestRow_(sh, row);
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
function pb_getBoard() {
  return lock_(function () {
    REQ_CACHE_ON_ = true; MEMO_.reqLast = 0; REQ_CACHE_ = null; PROJ_CACHE_ = null; SEEN_CACHE_ = null;
    try { return boardRead_(); } finally { REQ_CACHE_ON_ = false; REQ_CACHE_ = null; PROJ_CACHE_ = null; SEEN_CACHE_ = null; }
  });
}
function boardRead_() {
  return (function () {
    // Auto-register the signed-in viewer as a known person — see the rule at
    // PEOPLE_TAB. Every board load and nearly every mutation (most of which
    // return pb_getBoard() themselves) runs this, so the Collaborators
    // picker's list organically covers everyone who's actually used the app,
    // with no separate "register me" step anywhere.
    ensureKnownPerson_(userEmail_());
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var lastRow = sh.getLastRow();
    if (lastRow <= HEADER_ROW) {
      return { projects: [], lanes: LANES, owners: [], readAt: new Date().toISOString(),
               user: userEmail_(), running: null, archived: [], entities: ENTITIES,
               rate: getRate_(), canRate: mayRate_(), linkWarning: '', openRequests: readOpenRequests_(userEmail_()),
               myNotifications: readMyNotifications_(), earlierNotifications: [], knownPeople: readKnownPeople_() };
    }
    stampIds_(sh, lastRow);
    var n      = lastRow - HEADER_ROW;
    var values = sh.getRange(HEADER_ROW + 1, 1, n, CX.moreLinks).getValues();
    PROJ_CACHE_ = values;
    // Link column: smart chips first, then hyperlinks, then bare URLs.
    var links = readLinkColumn_(sh, HEADER_ROW + 1, n);
    // Needed inside the row loop for the per-person talk flag.
    var me = userEmail_();
    var projects = [];
    var owners   = {};
    for (var i = 0; i < n; i++) {
      var row  = values[i];
      var name = str_(row[CX.project - 1]);
      if (!name) continue;                       // blank rows are ignored entirely
      var owner = str_(row[CX.owner - 1]);
      // A cell can name several people ("Chelsey / Andrej", "Anna, Dayna").
      // Split it so each person shows up as their own entry in the owner
      // filter dropdown — otherwise filtering by "Andrej" would miss every
      // project he co-owns, since the whole combined string never matches
      // his name exactly.
      splitOwners_(owner).forEach(function (n) { owners[n] = true; });
      var rowNo = HEADER_ROW + 1 + i;
      var url   = links.urls[rowNo] || '';
      var lText = str_(row[CX.link - 1]) || str_(links.texts[rowNo]);
      projects.push({
        id       : str_(row[CX.id - 1]),
        row      : HEADER_ROW + 1 + i,
        project  : name,
        entity   : str_(row[CX.entity - 1]),
        status   : str_(row[CX.status - 1]),
        priority : str_(row[CX.priority - 1]),
        linkText : lText,
        linkUrl  : url,
        moreLinks: parseMoreLinks_(row[CX.moreLinks - 1]),
        owner    : owner,
        notes    : str_(row[CX.notes - 1]),
        andrej   : str_(row[CX.andrej - 1]),
        sort     : Number(row[CX.sort - 1]) || 0,
        talk     : hasTalk_(row[CX.talk - 1], me),
        collaborators : str_(row[CX.collaborators - 1])
      });
    }
    // Stable ordering: saved sort first, then sheet row for anything unsorted.
    projects.sort(function (a, b) {
      if (a.sort && b.sort) return a.sort - b.sort;
      if (a.sort) return -1;
      if (b.sort) return 1;
      return a.row - b.row;
    });
    // Archived projects leave the board but stay available in the panel.
    var archived = projects.filter(function (p) { return isArchived_(p.status); });
    projects     = projects.filter(function (p) { return !isArchived_(p.status); });
    // Time logged per project, plus this user's running timer if any.
    var sum = summarise_(readLog_(), me);
    // Most recent request-log entry per project, so a card can show "last
    // update" without every poll pulling the full history for every
    // project — just the newest row per id, same lightweight shape as the
    // time totals above.
    var lastRequest = readLastRequest_();
    var rateNow = realRate_();                                   // read once, not per card
    projects.forEach(function (p) {
      p.minutes = sum.totals[p.id] || 0;
      p.spent = Math.round(p.minutes / 60 * rateNow);
      p.lastRequest = lastRequest[p.id] || null;
    });
    archived.forEach(function (p) {
      p.minutes = sum.totals[p.id] || 0;
      p.spent = Math.round(p.minutes / 60 * rateNow);
      p.lastRequest = lastRequest[p.id] || null;
    });
    // Open Tech Support tickets, shaped like cards and dropped into their lane.
    // Their logged time keys on the same totals map, since the timer stores the
    // ticket id ("ts:<msgId>") in the log's Project ID column.
    var tickets = readTickets_(sum.totals);
    var myNotifs = readMyNotifications_(me);
    // Ticket owners feed the same dropdown as project owners, so assigning a
    // ticket to "Andrej" and filtering the board by "Andrej" are the same
    // list of names — no separate, drifting set of ticket-only owners.
    var ticketReqSet = readTicketRequestSet_();
    tickets.forEach(function (t) {
      splitOwners_(t.owner).forEach(function (n) { owners[n] = true; });
      t.addedToProject = !!(t.linkedProjectId &&
        ticketReqSet[t.linkedProjectId + '|' + ticketRequestNote_(t.from, t.email, t.project, t.message)]);
      // A ticket shows only the last update of its OWN Requests thread
      // (pb_addRequest accepts a "ts:<msgId>" id). It no longer borrows the
      // linked project's last update: that showed another person's old request
      // (e.g. "andrejsuske@yahoo.com · 10/13/2026") on a ticket that never had one.
      t.lastRequest = lastRequest[t.id] || null;
    });
    projects = projects.concat(tickets);
    // Open requests, with the ones that were created FROM a ticket ("Ticket from
    // X: ...", added to a project card) tagged with that ticket, so the left
    // column can show one line per ticket instead of several.
    var openReqs = readOpenRequests_(me);
    var tByKey = {};
    tickets.forEach(function (t) {
      if (t.linkedProjectId) tByKey[t.linkedProjectId + '|' + ticketRequestNote_(t.from, t.email, t.project, t.message)] = t.id;
    });
    openReqs.forEach(function (r) {
      var k = tByKey[r.projId + '|' + r.note];
      if (k) r.viaTicket = k;
    });
    // If the Link column holds smart chips but the Sheets advanced service
    // isn't enabled, say so plainly instead of silently showing no buttons.
    var linkWarning = '';
    var withText = projects.filter(function (p) { return p.linkText; }).length;
    var withUrl  = projects.filter(function (p) { return p.linkUrl; }).length;
    if (!links.diag.service) {
      linkWarning = 'Link buttons need the Sheets advanced service: in the Apps Script editor, '
                  + 'click Services (+), add "Google Sheets API" as "Sheets", then redeploy.'
                  + (links.diag.error ? ' (' + links.diag.error + ')' : '');
    } else if (withText > 0 && withUrl === 0) {
      linkWarning = 'The Link column has ' + withText + ' entr' + (withText === 1 ? 'y' : 'ies')
                  + ' but no readable URLs. Run pb_debugLinks() in the Apps Script editor '
                  + 'to see what those cells contain.';
    }
    return {
      projects : projects,
      lanes    : LANES,
      owners   : Object.keys(owners).sort(),
      readAt   : new Date().toISOString(),
      user     : me,
      archived : archived,
      entities : ENTITIES,
      rate     : getRate_(),
      canRate  : mayRate_(),
      linkWarning : linkWarning,
      openRequests : openReqs,
      myNotifications : myNotifs,
      earlierNotifications : safeEarlier_(me, myNotifs),
      knownPeople : readKnownPeople_(),
      milestones : readMilestones_(),
      reqStats : readRequestStats_(),
      running  : sum.running ? {
        projId  : sum.running.projId,
        project : sum.running.project,
        start   : sum.running.start,
        note    : sum.running.note
      } : null
    };
  })();
}
/* ------------------------------------------------- ticket archive (done) */
/**
 * Done Tech Support tickets, newest first: who sent it, what was asked, what
 * was done (the ticket's Notes, the replies in its own thread, and any
 * message sent to people when it was marked done). Read only when the
 * Ticket archive window is opened; the board's own refresh never calls it.
 */
function pb_getDoneTickets() {
  try { return fastRead_(readDoneTickets_); } catch (e) { return readDoneTickets_(); }
}
function readDoneTickets_() {
  var sh = tsTab_();
  if (!sh) return [];
  var last = sh.getLastRow();
  if (last < 2) return [];
  var vals = sh.getRange(2, 1, last - 1, TSB.projId).getValues();
  // Replies posted in a ticket's own thread (Requests rows keyed "ts:<msgId>").
  var threads = {};
  var rsh = reqSheet_();
  var rlast = rsh.getLastRow();
  if (rlast >= 2) {
    var rv = rsh.getRange(2, 1, rlast - 1, REQ_HEADERS.length).getValues();
    for (var q = 0; q < rv.length; q++) {
      var pid = str_(rv[q][REQ.projId - 1]);
      if (pid.indexOf('ts:') !== 0) continue;
      var pics = [];
      try { pics = JSON.parse(str_(rv[q][REQ.images - 1]) || '[]'); } catch (eP) {}
      if (!Array.isArray(pics)) pics = [];
      var isNote = str_(rv[q][REQ.type - 1]) === 'note';
      if (isNote && !pics.length) continue;            // text notes stay in the ticket's own history
      var rat = rv[q][REQ.at - 1];
      (threads[pid] = threads[pid] || []).push({
        user: str_(rv[q][REQ.user - 1]),
        kind: isNote ? 'note' : '',
        images: pics,
        at  : rat instanceof Date ? rat.getTime() : null,
        note: str_(rv[q][REQ.note - 1]).replace(/￼/g, ' ').replace(/[ \t]+/g, ' ').trim()
      });
    }
  }
  // Who was told when it was marked done (Done Notices tab).
  var told = {};
  try {
    var nsh = ss_().getSheetByName(NOTICE_TAB);
    if (nsh) {
      var first = noticeFirstRow_(nsh);
      var nlast = nsh.getLastRow();
      if (nlast >= first) {
        var nv = nsh.getRange(first, 1, nlast - first + 1, NOTICE_HEADERS.length).getValues();
        for (var z = 0; z < nv.length; z++) {
          var rid = str_(nv[z][NT.reqId - 1]);
          if (!rid) continue;
          (told[rid] = told[rid] || []).push({
            to  : str_(nv[z][NT.to - 1]),
            by  : str_(nv[z][NT.by - 1]),
            text: str_(nv[z][NT.text - 1]),
            at  : (nv[z][NT.at - 1] instanceof Date) ? nv[z][NT.at - 1].getTime() : null
          });
        }
      }
    }
  } catch (e) {}
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var row = vals[i];
    if (row[TSB.done - 1] !== true) continue;
    var msgId = str_(row[TSB.msgId - 1]);
    var subject = str_(row[TSB.subject - 1]);
    if (!msgId && !subject) continue;
    var rec = row[TSB.received - 1];
    var dat = row[TSB.doneAt - 1];
    var th = (threads['ts:' + msgId] || []).sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
    out.push({
      id       : 'ts:' + msgId,
      subject  : subject || '(no subject)',
      from     : str_(row[TSB.from - 1]),
      email    : str_(row[TSB.email - 1]),
      message  : str_(row[TSB.message - 1]).slice(0, 4000),
      received : rec instanceof Date ? rec.getTime() : null,
      doneAt   : dat instanceof Date ? dat.getTime() : null,
      owner    : str_(row[TSB.owner - 1]),
      project  : str_(row[TSB.projName - 1]),
      notes    : str_(row[TSB.notes - 1]),
      minutes  : Number(row[TSB.minutes - 1]) || 0,
      replies  : th,
      told     : told[msgId] || []
    });
  }
  out.sort(function (a, b) { return (b.doneAt || b.received || 0) - (a.doneAt || a.received || 0); });
  return out.slice(0, 500);
}

/* ------------------------------------------------ project progress summary */
/**
 * One row per active project: how many requests were raised, how many are
 * done, what is still outstanding (with who asked and how long ago), the last
 * activity and the time logged. Read only when the Progress window is opened.
 * Request text is shown only for projects you collaborate on, requests you
 * wrote yourself, or if you are an admin account, the same rule as the
 * Requests panel; everyone sees the counts.
 */
function pb_getProgress() {
  try { return fastRead_(readProgress_); } catch (e) { return readProgress_(); }
}
function readProgress_() {
  var me = (userEmail_() || '').toLowerCase();
  var isAdmin = NOTE_POSTERS.indexOf(me) >= 0;
  var psh = sheet_();
  ensureHelperColumns_(psh);
  var plast = psh.getLastRow();
  if (plast <= HEADER_ROW) return { projects: [], user: me };
  var pv = psh.getRange(HEADER_ROW + 1, 1, plast - HEADER_ROW, CX.collaborators).getValues();
  var rsh = reqSheet_();
  var rlast = rsh.getLastRow();
  var rv = rlast >= 2 ? rsh.getRange(2, 1, rlast - 1, REQ_HEADERS.length).getValues() : [];
  var byProj = {};
  for (var i = 0; i < rv.length; i++) {
    var r = rv[i];
    var pid = str_(r[REQ.projId - 1]);
    if (!pid) continue;
    var at = r[REQ.at - 1];
    var atMs = at instanceof Date ? at.getTime() : 0;
    var g = byProj[pid] || (byProj[pid] = { total: 0, done: 0, open: [], lastAt: 0 });
    if (atMs > g.lastAt) g.lastAt = atMs;
    var dn = r[REQ.done - 1];
    if (dn instanceof Date && dn.getTime() > g.lastAt) g.lastAt = dn.getTime();
    if (str_(r[REQ.parentId - 1])) continue;            // replies only count as activity
    if (str_(r[REQ.type - 1]) === 'note') continue;
    g.total++;
    if (dn instanceof Date) { g.done++; continue; }
    g.open.push({
      id      : str_(r[REQ.id - 1]),
      user    : str_(r[REQ.user - 1]),
      at      : atMs || null,
      priority: str_(r[REQ.priority - 1]),
      note    : str_(r[REQ.note - 1]).replace(/￼/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300),
      images  : str_(r[REQ.images - 1]) ? true : false
    });
  }
  var mins = summarise_(readLog_(), me).totals;
  var out = [];
  for (var k = 0; k < pv.length; k++) {
    var row = pv[k];
    var name = str_(row[CX.project - 1]);
    if (!name) continue;
    var status = str_(row[CX.status - 1]);
    if (isArchived_(status)) continue;
    var id = str_(row[CX.id - 1]);
    var g2 = byProj[id] || { total: 0, done: 0, open: [], lastAt: 0 };
    var collab = splitEmails_(row[CX.collaborators - 1]).indexOf(me) !== -1;
    var openOut = g2.open.filter(function (o) {
      return isAdmin || collab || (me && o.user.toLowerCase() === me);
    }).sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
    out.push({
      id       : id,
      project  : name,
      status   : status,
      owner    : str_(row[CX.owner - 1]),
      priority : str_(row[CX.priority - 1]),
      total    : g2.total,
      done     : g2.done,
      openCount: g2.open.length,
      open     : openOut,
      hidden   : g2.open.length - openOut.length,
      lastAt   : g2.lastAt || null,
      minutes  : mins[id] || 0
    });
  }
  return { projects: out, user: me };
}
function userEmail_() {
  // Version 86: the signed-in person comes from the session (see apiRpc_).
  // Session.getActiveUser() would now return the owner account, so it is only
  // used when a function is run by hand in the editor.
  if (CURRENT_USER_) return CURRENT_USER_;
  try { return Session.getActiveUser().getEmail() || ''; } catch (e) { return ''; }
}
/**
 * Read the Link column for every data row and return { rowNumber: url }.
 *
 * Column D holds Google Sheets *smart chips*, not ordinary hyperlinks. A chip
 * is a rich link entity, so getRichTextValues() returns nothing for it — the
 * URL only lives in the cell's chipRuns, which is exposed through the Sheets
 * advanced service rather than SpreadsheetApp.
 *
 * Order of preference per cell:
 *   1. chipRuns[].chip.richLinkProperties.uri   (smart chip)
 *   2. rich text link                            (ordinary hyperlink)
 *   3. cell text that is itself a URL            (pasted plain link)
 *
 * Requires the Sheets advanced service to be enabled (Services > Sheets).
 * If it isn't, this degrades to 2 and 3 rather than throwing.
 */
function readLinkColumn_(sh, firstRow, numRows) {
  var out   = {};
  var texts = {};
  var diag  = { service: false, chips: 0, error: '' };
  if (numRows <= 0) return { urls: out, texts: texts, diag: diag };
  if (FAST_) {
    if (!FAST_LINKS_) FAST_LINKS_ = fastLinkCells_();
    for (var q = 0; q < numRows; q++) {
      var fl = FAST_LINKS_.projects[firstRow - 1 + q];
      if (fl && fl[0]) out[firstRow + q] = fl[0];
      if (fl && fl[1]) texts[firstRow + q] = fl[1];
    }
    diag.service = true;
    return { urls: out, texts: texts, diag: diag };
  }
  // --- 1. smart chips, via the advanced service -----------------------------
  try {
    if (typeof Sheets !== 'undefined' && Sheets.Spreadsheets) {
      diag.service = true;
      var a1 = TAB_NAME + '!' + colLetter_(CX.link) + firstRow
             + ':' + colLetter_(CX.link) + (firstRow + numRows - 1);
      var resp = Sheets.Spreadsheets.get(SHEET_ID, {
        ranges: [a1],
        fields: 'sheets.data.rowData.values(formattedValue,chipRuns(chip(richLinkProperties(uri))))'
      });
      var data = resp && resp.sheets && resp.sheets[0] && resp.sheets[0].data && resp.sheets[0].data[0];
      var rowData = (data && data.rowData) || [];
      for (var i = 0; i < rowData.length; i++) {
        var vals = rowData[i] && rowData[i].values;
        var cellData = vals && vals[0];
        if (!cellData) continue;
        // A chip's display text lives in formattedValue; the plain cell value
        // is frequently empty for chips.
        var fv = str_(cellData.formattedValue);
        if (fv) texts[firstRow + i] = fv;
        if (!cellData.chipRuns) continue;
        for (var j = 0; j < cellData.chipRuns.length; j++) {
          var run = cellData.chipRuns[j];
          var uri = run && run.chip && run.chip.richLinkProperties && run.chip.richLinkProperties.uri;
          if (uri) { out[firstRow + i] = uri; diag.chips++; break; }   // first chip in the cell wins
        }
      }
    }
  } catch (e) {
    // Advanced service missing or not authorised — fall through to the
    // SpreadsheetApp methods below. Logged, never fatal.
    diag.error = String((e && e.message) || e);
    console.warn('Smart chip read unavailable: ' + diag.error);
  }
  // --- 2 & 3. hyperlink, then bare URL text ---------------------------------
  var rich = sh.getRange(firstRow, CX.link, numRows, 1).getRichTextValues();
  var text = sh.getRange(firstRow, CX.link, numRows, 1).getValues();
  for (var k = 0; k < numRows; k++) {
    var row = firstRow + k;
    if (out[row]) continue;                      // chip already gave us a URL
    var rt = rich[k][0];
    var url = '';
    if (rt) {
      url = rt.getLinkUrl() || '';
      if (!url) {
        var runs = rt.getRuns() || [];
        for (var r = 0; r < runs.length; r++) {
          var ru = runs[r].getLinkUrl();
          if (ru) { url = ru; break; }
        }
      }
    }
    if (!url) {
      var t = str_(text[k][0]);
      if (/^https?:\/\/\S+$/i.test(t)) url = t;
    }
    if (url) out[row] = url;
  }
  return { urls: out, texts: texts, diag: diag };
}
/** 1 -> "A", 4 -> "D", 27 -> "AA" */
function colLetter_(n) {
  var s = '';
  while (n > 0) {
    var m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = (n - m - 1) / 26;
  }
  return s;
}
/**
 * DIAGNOSTIC — run this from the Apps Script editor and read the log
 * (Execution log, or View > Logs) to see exactly what column D contains
 * and which read path, if any, produced a URL.
 *
 * Run it by selecting "pb_debugLinks" in the function dropdown and pressing Run.
 */
function pb_debugLinks() {
  var out = [];
  function say(s) { out.push(s); console.log(s); }
  say('=== Link column diagnostic ===');
  say('Spreadsheet: ' + SHEET_ID);
  say('Tab: ' + TAB_NAME + '   Link column: ' + colLetter_(CX.link));
  // 1. Is the advanced service actually available?
  var hasSheets = false;
  try {
    hasSheets = (typeof Sheets !== 'undefined') && !!Sheets.Spreadsheets;
  } catch (e) {
    say('!! Sheets service threw: ' + e.message);
  }
  say('Sheets advanced service available: ' + hasSheets);
  if (!hasSheets) {
    say('');
    say('>> FIX: in the Apps Script editor, click Services (+), add');
    say('>> "Google Sheets API", keep the identifier as "Sheets", save,');
    say('>> then redeploy. Smart chips cannot be read without it.');
    return out.join('\n');
  }
  var sh = sheet_();
  var lastRow = sh.getLastRow();
  var n = Math.min(12, lastRow - HEADER_ROW);   // first dozen data rows
  if (n <= 0) { say('No data rows found.'); return out.join('\n'); }
  var first = HEADER_ROW + 1;
  var a1 = TAB_NAME + '!' + colLetter_(CX.link) + first
         + ':' + colLetter_(CX.link) + (first + n - 1);
  say('Range inspected: ' + a1);
  say('');
  // 2. Raw API response, unfiltered, so we can see every field present.
  var resp;
  try {
    resp = Sheets.Spreadsheets.get(SHEET_ID, {
      ranges: [a1],
      fields: 'sheets.data.rowData.values(formattedValue,userEnteredValue,hyperlink,textFormatRuns,chipRuns)'
    });
  } catch (e) {
    say('!! Sheets.Spreadsheets.get failed: ' + e.message);
    say('>> If this says permission denied, redeploy the web app and');
    say('>> re-authorise when prompted.');
    return out.join('\n');
  }
  var data = resp && resp.sheets && resp.sheets[0] && resp.sheets[0].data && resp.sheets[0].data[0];
  var rowData = (data && data.rowData) || [];
  say('Rows returned by the API: ' + rowData.length);
  say('');
  var names = sh.getRange(first, CX.project, n, 1).getValues();
  var rich  = sh.getRange(first, CX.link, n, 1).getRichTextValues();
  var text  = sh.getRange(first, CX.link, n, 1).getValues();
  var chipCount = 0, linkCount = 0, bareCount = 0, noneCount = 0;
  for (var i = 0; i < n; i++) {
    var rowNo = first + i;
    var pname = str_(names[i][0]);
    if (!pname) continue;
    var vals = rowData[i] && rowData[i].values;
    var cd = vals && vals[0];
    var chipUri = '';
    if (cd && cd.chipRuns) {
      for (var j = 0; j < cd.chipRuns.length; j++) {
        var ru = cd.chipRuns[j];
        var u = ru && ru.chip && ru.chip.richLinkProperties && ru.chip.richLinkProperties.uri;
        if (u) { chipUri = u; break; }
      }
    }
    var rtUrl = '';
    var rt = rich[i][0];
    if (rt) {
      rtUrl = rt.getLinkUrl() || '';
      if (!rtUrl) {
        var runs = rt.getRuns() || [];
        for (var r = 0; r < runs.length; r++) {
          var q = runs[r].getLinkUrl();
          if (q) { rtUrl = q; break; }
        }
      }
    }
    var plain = str_(text[i][0]);
    var bare = /^https?:\/\/\S+$/i.test(plain) ? plain : '';
    var verdict = chipUri ? 'CHIP' : rtUrl ? 'HYPERLINK' : bare ? 'BARE URL' : 'NOTHING';
    if (chipUri) chipCount++; else if (rtUrl) linkCount++; else if (bare) bareCount++; else noneCount++;
    say('row ' + rowNo + '  ' + pname);
    say('   plain cell value : "' + plain + '"');
    say('   formattedValue   : "' + (cd && cd.formattedValue ? cd.formattedValue : '') + '"');
    say('   has chipRuns     : ' + !!(cd && cd.chipRuns) +
        (cd && cd.chipRuns ? ' (' + cd.chipRuns.length + ' run(s))' : ''));
    say('   has hyperlink    : ' + !!(cd && cd.hyperlink));
    say('   RESULT           : ' + verdict + (chipUri || rtUrl || bare ? '  ' + (chipUri || rtUrl || bare) : ''));
    // If nothing was found but the cell clearly holds something, dump the raw
    // cell object so we can see what shape it actually is.
    if (verdict === 'NOTHING' && cd) {
      say('   RAW CELL         : ' + JSON.stringify(cd));
    }
    say('');
  }
  say('--- summary of first ' + n + ' rows ---');
  say('  chips      : ' + chipCount);
  say('  hyperlinks : ' + linkCount);
  say('  bare urls  : ' + bareCount);
  say('  nothing    : ' + noneCount);
  return out.join('\n');
}
/* ---------------------------------------------------------------- work log */
/** True if a status cell means archived, whatever the casing or spacing. */
function isArchived_(s) {
  return str_(s).toLowerCase() === ARCHIVED.toLowerCase();
}
/**
 * Get the Work Log tab, creating and formatting it on first use.
 */
function logSheet_() {
  if (!MEMO_.log) MEMO_.log = logSheet_raw_();
  return MEMO_.log;
}
function logSheet_raw_() {
  var ss = ss_();
  var sh = ss.getSheetByName(LOG_TAB);
  if (!sh) {
    sh = ss.insertSheet(LOG_TAB);
    sh.getRange(1, 1, 1, LOG_HEADERS.length)
      .setValues([LOG_HEADERS])
      .setFontWeight('bold')
      .setBackground('#E8F1DE');
    sh.setFrozenRows(1);
    sh.setColumnWidth(LOG.id, 130);
    sh.setColumnWidth(LOG.projId, 130);
    sh.setColumnWidth(LOG.project, 260);
    sh.setColumnWidth(LOG.user, 180);
    sh.setColumnWidth(LOG.start, 160);
    sh.setColumnWidth(LOG.end, 160);
    sh.setColumnWidth(LOG.minutes, 80);
    sh.setColumnWidth(LOG.note, 260);
    sh.setColumnWidth(LOG.entity, 70);
    sh.getRange(2, LOG.start, sh.getMaxRows() - 1, 2).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.hideColumns(LOG.id);
    sh.hideColumns(LOG.projId);
  } else if (str_(sh.getRange(1, 1).getValue()) === '') {
    // Tab exists but is empty — lay the headers in.
    sh.getRange(1, 1, 1, LOG_HEADERS.length)
      .setValues([LOG_HEADERS])
      .setFontWeight('bold')
      .setBackground('#E8F1DE');
    sh.setFrozenRows(1);
  }
  // Older tabs (created before the Entity column existed) get it added here,
  // same ensure-not-overwrite pattern as the Tech Support headers.
  ensureTsHeader_(sh, LOG.entity, 'Entity');
  return sh;
}
/**
 * All log rows as objects. Rows with no start are skipped.
 */
function readLog_() {
  var sh = logSheet_();
  var last = sh.getLastRow();
  if (last < 2) return [];
  var vals = sh.getRange(2, 1, last - 1, LOG_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var start = r[LOG.start - 1];
    if (!start) continue;
    out.push({
      row     : 2 + i,
      id      : str_(r[LOG.id - 1]),
      projId  : str_(r[LOG.projId - 1]),
      project : str_(r[LOG.project - 1]),
      user    : str_(r[LOG.user - 1]),
      start   : start instanceof Date ? start.getTime() : null,
      end     : r[LOG.end - 1] instanceof Date ? r[LOG.end - 1].getTime() : null,
      minutes : Number(r[LOG.minutes - 1]) || 0,
      note    : str_(r[LOG.note - 1])
    });
  }
  return out;
}
/* -------------------------------------------------------------------- requests */
/**
 * Get the Requests tab, creating and formatting it on first use. Same
 * append-only shape and setup as the Work Log tab.
 */
function reqSheet_() {
  if (!MEMO_.req) MEMO_.req = reqSheet_raw_();
  return MEMO_.req;
}
function reqSheet_raw_() {
  var ss = ss_();
  var sh = ss.getSheetByName(REQ_TAB);
  if (!sh) {
    sh = ss.insertSheet(REQ_TAB);
    sh.getRange(1, 1, 1, REQ_HEADERS.length)
      .setValues([REQ_HEADERS])
      .setFontWeight('bold')
      .setBackground('#E8F1DE');
    sh.setFrozenRows(1);
    sh.setColumnWidth(REQ.id, 130);
    sh.setColumnWidth(REQ.projId, 130);
    sh.setColumnWidth(REQ.project, 220);
    sh.setColumnWidth(REQ.user, 180);
    sh.setColumnWidth(REQ.at, 140);
    sh.setColumnWidth(REQ.note, 420);
    sh.setColumnWidth(REQ.parentId, 130);
    sh.setColumnWidth(REQ.done, 140);
    sh.setColumnWidth(REQ.doneBy, 180);
    sh.setColumnWidth(REQ.images, 260);
    sh.setColumnWidth(REQ.priority, 80);
    sh.setColumnWidth(REQ.editedAt, 140);
    sh.setColumnWidth(REQ.ackAt, 140);
    sh.setColumnWidth(REQ.type, 80);
    sh.getRange(2, REQ.at, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(2, REQ.done, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(2, REQ.editedAt, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(2, REQ.ackAt, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.hideColumns(REQ.id);
    sh.hideColumns(REQ.projId);
    sh.hideColumns(REQ.parentId);
  } else if (str_(sh.getRange(1, 1).getValue()) === '') {
    sh.getRange(1, 1, 1, REQ_HEADERS.length)
      .setValues([REQ_HEADERS])
      .setFontWeight('bold')
      .setBackground('#E8F1DE');
    sh.setFrozenRows(1);
  }
  if (FAST_) return sh;
  if (sh.getMaxColumns() >= REQ.type && !onceAnHour_('requests')) return sh;
  // Older tabs (created before threading/Done/images/edit existed) get the
  // new columns added here, same ensure-not-overwrite pattern as Work Log's
  // Entity column and the Tech Support tab's board-owned columns.
  ensureTsHeader_(sh, REQ.parentId, 'Parent ID');
  ensureTsHeader_(sh, REQ.done, 'Done At');
  ensureTsHeader_(sh, REQ.doneBy, 'Done By');
  ensureTsHeader_(sh, REQ.images, 'Images');
  ensureTsHeader_(sh, REQ.priority, 'Priority');
  ensureTsHeader_(sh, REQ.editedAt, 'Edited At');
  ensureTsHeader_(sh, REQ.ackAt, 'Ack At');
  ensureTsHeader_(sh, REQ.type, 'Type');
  sh.hideColumns(REQ.parentId);
  return sh;
}
/**
 * The Drive folder Request images get uploaded into — created once, next
 * to the spreadsheet itself so it's easy to find, and cached by id in
 * script properties afterward. Falls back to a name search first (covers a
 * script-properties reset without creating a duplicate folder every time),
 * and to the Drive root if the spreadsheet somehow has no parent folder.
 */
function imagesFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(IMAGES_FOLDER_KEY);
  if (id) {
    try { return DriveApp.getFolderById(id); }
    catch (e) { /* stale id — fall through and re-resolve/create */ }
  }
  var found = DriveApp.getFoldersByName(IMAGES_FOLDER_NAME);
  var folder = found.hasNext() ? found.next() : null;
  if (!folder) {
    var parents = DriveApp.getFileById(SHEET_ID).getParents();
    var parent = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
    folder = parent.createFolder(IMAGES_FOLDER_NAME);
  }
  props.setProperty(IMAGES_FOLDER_KEY, folder.getId());
  return folder;
}
/**
 * Upload one image (already base64-encoded client-side, no data: prefix)
 * to the images folder and return what the frontend needs to show it: a
 * direct-embeddable <img> src, a click-through Drive URL, and the id in
 * case anything ever needs to touch the file again.
 * @param {{name:string, mimeType:string, data:string}} img
 */
function uploadRequestImage_(img) {
  var bytes = Utilities.base64Decode(img.data);
  var blob = Utilities.newBlob(bytes, img.mimeType || 'image/jpeg', img.name || ('image-' + uuid_() + '.jpg'));
  var file = imagesFolder_().createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return {
    id     : file.getId(),
    // Google increasingly breaks drive.google.com/uc?export=view&id=... for
    // direct <img> embedding — it often serves the "can't scan this file
    // for viruses" interstitial or an outright broken image instead of the
    // bytes, even for a file shared anyone-with-link. The /thumbnail
    // endpoint is the more reliable one for hotlinked embeds; sz=w2000 asks
    // for a rendition wide enough that it never visibly upscales.
    url    : 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w2000',
    viewUrl: file.getUrl(),
    name   : str_(img.name)
  };
}
/**
 * Find a Requests row by its own entry id. Needed now that Requests has a
 * mutation path (pb_setRequestDone) and a lookup path (a reply must point
 * at a real parent) — Work Log's readLog_()-then-filter pattern doesn't fit
 * here since callers only ever want a single row, not the whole tab.
 */
function reqRowOfId_(sh, id) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, REQ.id, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (str_(ids[i][0]) === id) return 2 + i;
  }
  return 0;
}
/**
 * Every request entry posted against one project, newest first. Read fresh
 * from the sheet each time rather than cached — this is meant to be the
 * live record colleagues are actually reading, so a stale view defeats the
 * point.
 * @param {{id:string}} req  the project's stable _id
 */
function pb_getRequests(req) {
  var projId = str_(req && req.id);
  if (!projId) return [];
  var sh = reqSheet_();
  var last = reqLast_(sh);
  if (last < 2) return [];
  var vals = reqVals_(sh, last);
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    if (str_(r[REQ.projId - 1]) !== projId) continue;
    var at = r[REQ.at - 1];
    var doneAt = r[REQ.done - 1];
    var editedAt = r[REQ.editedAt - 1];
    var imagesRaw = str_(r[REQ.images - 1]);
    var images = [];
    if (imagesRaw) {
      try { images = JSON.parse(imagesRaw); } catch (e) { images = []; }
    }
    out.push({
      id      : str_(r[REQ.id - 1]),
      user    : str_(r[REQ.user - 1]),
      at      : at instanceof Date ? at.getTime() : null,
      note    : str_(r[REQ.note - 1]),
      parentId: str_(r[REQ.parentId - 1]),
      done    : doneAt instanceof Date ? doneAt.getTime() : null,
      doneBy  : str_(r[REQ.doneBy - 1]),
      images  : images,
      priority: str_(r[REQ.priority - 1]),
      type    : str_(r[REQ.type - 1]),
      edited  : editedAt instanceof Date ? editedAt.getTime() : null
    });
  }
  // Flat and newest-first, same as before — the frontend groups replies
  // under their parent note itself, this just has to carry enough (id,
  // parentId, done) for it to do that.
  out.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  return out;
}
/**
 * Newest request entry per project id, for the board's "last update" badge.
 * A single pass over the whole tab, keeping only the latest row per id —
 * pb_getBoard() needs this on every poll, so it can't afford to ship the
 * full history for every project each time; pb_getRequests() is what a
 * detail view calls for the real, complete feed.
 */
function readLastRequest_() {
  var sh = reqSheet_();
  var last = reqLast_(sh);
  var out = {};
  if (last < 2) return out;
  var vals = reqVals_(sh, last);
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var pid = str_(r[REQ.projId - 1]);
    if (!pid) continue;
    var at = r[REQ.at - 1];
    var atMs = at instanceof Date ? at.getTime() : 0;
    if (!out[pid] || atMs > out[pid].at) {
      out[pid] = { user: str_(r[REQ.user - 1]), at: atMs };
    }
  }
  return out;
}
/**
 * Every open, top-level request across the whole board — a top-level note
 * (blank parentId) that hasn't been marked done, and is actually attached to
 * a real project (blank projId means an ad-hoc/ticket note with nothing to
 * nudge about). This feeds the board's "Requests" nudge panel in the No
 * status pool column, so people don't have to open every project just to
 * see what's still waiting on them. Replies aren't included — a reply only
 * ever makes sense in the context of the note it's threaded under, so
 * nudging on it separately would just be noise.
 * Sorted by priority first (Emergency, then 1/2/3, then no priority last),
 * oldest-first within the same priority — the point of a nudge list is to
 * surface what most needs attention, and within a tier, what's been sitting
 * longest, not to mirror the feed's newest-first reading order.
 *
 * Who sees what: nobody sees a request they posted themselves. The two
 * admin accounts (NOTE_POSTERS) see every other open request; everyone else
 * sees only open requests on projects where they are listed as a collaborator
 * (CX.collaborators).
 * @param {string=} me  signed-in email; defaults to userEmail_().
 */
function readOpenRequests_(me) {
  me = (me || userEmail_() || '').toLowerCase();
  var isAdmin = NOTE_POSTERS.indexOf(me) >= 0;
  var myProjects = {};
  if (!isAdmin) {
    if (!me) return [];
    var psh = sheet_();
    ensureHelperColumns_(psh);
    var plast = psh.getLastRow();
    if (plast > HEADER_ROW) {
      var pv = psh.getRange(HEADER_ROW + 1, 1, plast - HEADER_ROW, CX.collaborators).getValues();
      for (var q = 0; q < pv.length; q++) {
        if (splitEmails_(pv[q][CX.collaborators - 1]).indexOf(me) !== -1) {
          myProjects[str_(pv[q][CX.id - 1])] = true;
        }
      }
    }
  }
  var sh = reqSheet_();
  var last = reqLast_(sh);
  if (last < 2) return [];
  var vals = reqVals_(sh, last);
  // Threads where someone else @mentioned me (in the request or any reply)
  // since I last opened that project: they show here even if I am not a
  // collaborator on it. Opening the project moves the watermark and clears them.
  var mentionedThreads = {};
  if (me) {
    var seenMap = readCollabSeenMap_(me);
    for (var k = 0; k < vals.length; k++) {
      var mr = vals[k];
      if (str_(mr[REQ.user - 1]).toLowerCase() === me) continue;
      if (!mentionsEmail_(str_(mr[REQ.note - 1]), me)) continue;
      var mat = mr[REQ.at - 1];
      if (!(mat instanceof Date) || mat.getTime() <= (seenMap[str_(mr[REQ.projId - 1])] || 0)) continue;
      mentionedThreads[str_(mr[REQ.parentId - 1]) || str_(mr[REQ.id - 1])] = true;
    }
  }
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var projId = str_(r[REQ.projId - 1]);
    if (!projId) continue;
    // Your own open request stays in your panel until it is marked done, so
    // whoever asked can always see what is still outstanding.
    var isMine = str_(r[REQ.user - 1]).toLowerCase() === me;
    if (!isAdmin && !isMine && !myProjects[projId] && !mentionedThreads[str_(r[REQ.id - 1])]) continue;
    if (str_(r[REQ.parentId - 1])) continue;
    if (str_(r[REQ.type - 1]) === 'note') continue;
    if (r[REQ.done - 1] instanceof Date) continue;
    var at = r[REQ.at - 1];
    var imagesRaw = str_(r[REQ.images - 1]);
    var images = [];
    if (imagesRaw) {
      try { images = JSON.parse(imagesRaw); } catch (e) { images = []; }
    }
    out.push({
      id      : str_(r[REQ.id - 1]),
      projId  : projId,
      project : str_(r[REQ.project - 1]),
      user    : str_(r[REQ.user - 1]),
      at      : at instanceof Date ? at.getTime() : null,
      note    : str_(r[REQ.note - 1]),
      images  : images,
      priority: str_(r[REQ.priority - 1])
    });
  }
  var rank = function (p) {
    if (p === 'E') return 0;
    var n = parseInt(p, 10);
    return isNaN(n) ? 99 : n;
  };
  out.sort(function (a, b) {
    var d = rank(a.priority) - rank(b.priority);
    return d !== 0 ? d : (a.at || 0) - (b.at || 0);
  });
  return out;
}
/**
 * The signed-in person's own requests that someone else has marked done,
 * which they haven't acknowledged yet — one half of the notification
 * system: no email, no Slack, nothing external, just "here's what got
 * resolved for you" waiting the next time this person opens the board.
 * Feeds the header's notification bell together with
 * readMyReplyNotifications_ (see pb_ackRequest/pb_ackAllRequests for the
 * other half).
 *
 * Three conditions: it's this person's own entry (REQ.user === me), it's
 * been marked done (REQ.done set), and either it hasn't been acknowledged
 * yet (REQ.ackAt blank) or — belt and suspenders — someone reopened it after
 * a previous ack without a fresh ack landing (shouldn't happen given how
 * pb_setRequestDone clears Done At on reopen, but cheap to guard anyway).
 * Deliberately excludes the case where REQ.doneBy === REQ.user — marking
 * your own request done isn't something you need to be notified about.
 * (This is also what keeps a "Post as note" entry out of the bell: it is
 * written already done, by its own author.)
 *
 * Unlike readOpenRequests_, this intentionally does NOT skip replies or
 * require a real project id — pb_setRequestDone works on any entry, so this
 * mirrors that rather than assuming only top-level project notes get marked
 * done (a ticket's own request, or in principle a reply, should still
 * notify its author the same way).
 * @param {string=} me  the caller's email; resolved from userEmail_() if
 *   omitted so this can be called standalone as well as from pb_getBoard(),
 *   which already has it on hand.
 */
function readMyDoneRequests_(me) {
  me = me || userEmail_();
  if (!me) return [];
  var meLower = me.toLowerCase();
  var sh = reqSheet_();
  var last = reqLast_(sh);
  if (last < 2) return [];
  var vals = reqVals_(sh, last);
  // Who took part in each entry's thread: the entry's own author, plus the
  // author of every reply directly under it. Each participant carries the
  // later of (when they posted, when they acked) so we know how far through
  // the thread they have already looked.
  var threads = {};
  function add_(key, user, at, ackAt) {
    if (!key) return;
    (threads[key] = threads[key] || []).push({
      user : user,
      seen : Math.max(at instanceof Date ? at.getTime() : 0,
                      ackAt instanceof Date ? ackAt.getTime() : 0)
    });
  }
  for (var i = 0; i < vals.length; i++) {
    var r0 = vals[i];
    var u0 = str_(r0[REQ.user - 1]).toLowerCase();
    add_(str_(r0[REQ.id - 1]), u0, r0[REQ.at - 1], r0[REQ.ackAt - 1]);
    add_(str_(r0[REQ.parentId - 1]), u0, r0[REQ.at - 1], r0[REQ.ackAt - 1]);
  }
  var out = [];
  for (var k = 0; k < vals.length; k++) {
    var r = vals[k];
    var doneAt = r[REQ.done - 1];
    if (!(doneAt instanceof Date)) continue;
    var doneBy = str_(r[REQ.doneBy - 1]);
    if (doneBy.toLowerCase() === meLower) continue;
    var id = str_(r[REQ.id - 1]);
    // Told about it if I wrote the entry OR replied under it.
    var seenThrough = -1;
    (threads[id] || []).forEach(function (p) {
      if (p.user === meLower && p.seen > seenThrough) seenThrough = p.seen;
    });
    if (seenThrough < 0) continue;
    if (doneAt.getTime() <= seenThrough) continue;
    out.push({
      id      : id,
      projId  : str_(r[REQ.projId - 1]),
      project : str_(r[REQ.project - 1]),
      note    : str_(r[REQ.note - 1]),
      doneAt  : doneAt.getTime(),
      doneBy  : doneBy
    });
  }
  // Most recently resolved first — that's the one most likely to still be
  // fresh in the requester's mind.
  out.sort(function (a, b) { return (b.doneAt || 0) - (a.doneAt || 0); });
  return out;
}
/**
 * The other half of the notification system: threads the signed-in person
 * started that someone else has replied to since. Only top-level entries
 * count as a "thread" here (a reply has nothing threaded under IT, so there's
 * nothing to notify about on a reply-to-a-reply) and only replies from
 * someone other than the thread's own author count as new activity — the
 * requester answering their own thread again isn't something they need to be
 * told about.
 *
 * Reuses REQ.ackAt as its watermark, same column readMyDoneRequests_ reads —
 * see the note on REQ.ackAt for why one column covers both. On top of the
 * explicit ack (opening the thread from the bell, or "mark all read"), this
 * also treats the author's own most recent reply in the thread as an
 * implicit ack: if they've already replied after the last other-person
 * activity, they've clearly seen it, even though they never touched the
 * bell. Without that, replying straight from the board (the normal way,
 * not through the bell) would leave the notification stuck showing forever.
 * @param {string=} me  see readMyDoneRequests_ for why this is optional.
 */
function readMyReplyNotifications_(me) {
  me = me || userEmail_();
  if (!me) return [];
  var sh = reqSheet_();
  var last = reqLast_(sh);
  if (last < 2) return [];
  var vals = reqVals_(sh, last);
  var byId = {};
  var repliesByParent = {};
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var at = r[REQ.at - 1];
    var ackAt = r[REQ.ackAt - 1];
    var entry = {
      id      : str_(r[REQ.id - 1]),
      projId  : str_(r[REQ.projId - 1]),
      project : str_(r[REQ.project - 1]),
      user    : str_(r[REQ.user - 1]),
      at      : at instanceof Date ? at.getTime() : 0,
      note    : str_(r[REQ.note - 1]),
      parentId: str_(r[REQ.parentId - 1]),
      ackAt   : ackAt instanceof Date ? ackAt.getTime() : 0
    };
    byId[entry.id] = entry;
    if (entry.parentId) {
      (repliesByParent[entry.parentId] = repliesByParent[entry.parentId] || []).push(entry);
    }
  }
  var out = [];
  Object.keys(byId).forEach(function (id) {
    var t = byId[id];
    if (t.parentId) return;          // only top-level entries start a "thread"
    var replies = repliesByParent[id] || [];
    if (!replies.length) return;
    // A participant is anyone who authored the request OR any reply under it
    // — not just the requester. Without this, the person answering a request
    // (e.g. asking a clarifying question) never found out the requester had
    // answered back, since only the thread's starter was ever notified.
    var lastOtherAt = 0, lastOtherBy = '', lastOtherNote = '';
    var participating = (t.user === me);
    var myLastActivityAt = participating ? t.at : 0;
    var myAckAt = participating ? (t.ackAt || 0) : 0;
    replies.forEach(function (rp) {
      if (rp.user === me) {
        participating = true;
        if (rp.at > myLastActivityAt) myLastActivityAt = rp.at;
        if ((rp.ackAt || 0) > myAckAt) myAckAt = rp.ackAt;
      } else if (rp.at > lastOtherAt) {
        lastOtherAt = rp.at;
        lastOtherBy = rp.user;
        lastOtherNote = rp.note;
      }
    });
    if (!participating || !lastOtherAt) return;
    var seenThrough = Math.max(myAckAt, myLastActivityAt);
    if (lastOtherAt <= seenThrough) return;
    out.push({
      id      : t.id,             // ack target is the thread's own top-level entry
      projId  : t.projId,
      project : t.project,
      note    : lastOtherNote,
      kind    : 'reply',
      at      : lastOtherAt,
      byWhom  : lastOtherBy
    });
  });
  out.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  return out;
}
// People — the master list behind the Collaborators multi-select in
// DetailModal/AddModal. Lives in a tab named "DD Table" (renamed by hand
// after this shipped as "People" — the tab name is otherwise never shown
// anywhere in the UI, so PEOPLE_TAB is the only place this matters).
// Deliberately just a bare list of emails, one per row, no header and no
// other column — at the user's request ("just have a list of mails no added
// at or whatever"), not the header-row/timestamp shape every other tab here
// uses. Two ways rows get into it: automatically, whenever anyone loads or
// acts on the board (see ensureKnownPerson_, called from pb_getBoard() with
// the signed-in viewer's own email), so the list organically fills up with
// everyone who's actually used the app; and by hand, via pb_addPerson — for
// a stakeholder who should get collaborator nudges but will never open the
// board themselves. Deliberately NOT append-only, same reasoning as Collab
// Acks: this is a roster, not a log, so pb_addPerson/ensureKnownPerson_
// dedupe (case-insensitively) rather than appending a new row every time the
// same person is seen again.
var PEOPLE_TAB = 'DD Table';
/** Get the People tab, creating it (blank, no header) on first use. */
function peopleSheet_() {
  if (!MEMO_.people) MEMO_.people = peopleSheet_raw_();
  return MEMO_.people;
}
function peopleSheet_raw_() {
  var ss = ss_();
  var sh = ss.getSheetByName(PEOPLE_TAB);
  if (!sh) {
    sh = ss.insertSheet(PEOPLE_TAB);
    sh.setColumnWidth(1, 240);
  }
  return sh;
}
/** Every known email, sorted, deduped case-insensitively. */
function readKnownPeople_() {
  var sh = peopleSheet_();
  var last = sh.getLastRow();
  if (last < 1) return [];
  var vals = sh.getRange(1, 1, last, 1).getValues();
  var seen = {};
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var e = str_(vals[i][0]).toLowerCase();
    if (!e || seen[e]) continue;
    seen[e] = true;
    out.push(e);
  }
  out.sort();
  return out;
}
/**
 * Add one email to the People tab if it isn't already there (case-
 * insensitive). Silently no-ops on a blank email — this is what lets
 * pb_getBoard() call it unconditionally with whatever userEmail_() returns,
 * including '' when nobody's signed in / running from the editor, without
 * an extra guard at every call site.
 */
function ensureKnownPerson_(email) {
  var e = str_(email).toLowerCase();
  if (!e) return;
  var sh = peopleSheet_();
  var last = sh.getLastRow();
  if (last >= 1) {
    var vals = sh.getRange(1, 1, last, 1).getValues();
    for (var i = 0; i < vals.length; i++) {
      if (str_(vals[i][0]).toLowerCase() === e) return;   // already known
    }
  }
  sh.getRange(sh.getLastRow() + 1, 1).setValue(cellText_(email));
}
/**
 * Remove one email from the People tab, by hand — the other half of "editable
 * list of gmails". Only removes what's actually stored there; has no effect
 * on the auto-registration ensureKnownPerson_() does, so someone who's
 * genuinely used the app will simply reappear next time they do something —
 * this is for pruning a manually-added stakeholder who no longer needs to be
 * offered as a collaborator, not for hiding an active user.
 * @param {{email:string}} req
 */
function pb_removePerson(req) {
  return lock_(function () {
    var e = str_(req && req.email).toLowerCase();
    if (!e) return pb_getBoard();
    var sh = peopleSheet_();
    var last = sh.getLastRow();
    if (last >= 1) {
      var vals = sh.getRange(1, 1, last, 1).getValues();
      for (var i = vals.length - 1; i >= 0; i--) {
        if (str_(vals[i][0]).toLowerCase() === e) deleteRequestRow_(sh, 1 + i);
      }
    }
    return pb_getBoard();
  });
}
/**
 * Add one email to the People tab by hand — the "editable list of gmails"
 * the Collaborators picker draws from, for someone who should be offered as
 * a collaborator without having ever acted in the app themselves.
 * @param {{email:string}} req
 */
function pb_addPerson(req) {
  return lock_(function () {
    var email = str_(req && req.email);
    if (!email) throw new Error('Missing email.');
    ensureKnownPerson_(email);
    return pb_getBoard();
  });
}
// Collab Acks — a small lookup table, NOT append-only (deliberately, unlike
// every other tab here): one row per (project, collaborator email) pair,
// upserted, holding when that person last saw that project's activity. This
// is what turns CX.collaborators + CX.lastEventAt/By/Desc into an actual
// per-person "is there something new for me" check (see
// readMyCollabNotifications_) — a collaborator isn't the entry's own author
// the way Requests' ackAt assumes, so there's no single row to stamp a
// personal watermark onto; it needs its own (project × person) key instead.
var COLLAB_TAB     = 'Collab Acks';
var COLLAB_HEADERS = ['Project ID', 'Email', 'Seen At'];
var CA = { projId: 1, email: 2, seenAt: 3 };
/** Get the Collab Acks tab, creating and formatting it on first use. */
function collabAckSheet_() {
  if (!MEMO_.collab) MEMO_.collab = collabAckSheet_raw_();
  return MEMO_.collab;
}
function collabAckSheet_raw_() {
  var ss = ss_();
  var sh = ss.getSheetByName(COLLAB_TAB);
  if (!sh) {
    sh = ss.insertSheet(COLLAB_TAB);
    sh.getRange(1, 1, 1, COLLAB_HEADERS.length)
      .setValues([COLLAB_HEADERS])
      .setFontWeight('bold')
      .setBackground('#E8F1DE');
    sh.setFrozenRows(1);
    sh.setColumnWidth(CA.projId, 130);
    sh.setColumnWidth(CA.email, 220);
    sh.setColumnWidth(CA.seenAt, 140);
    sh.getRange(2, CA.seenAt, sh.getMaxRows() - 1, 1).setNumberFormat('yyyy-mm-dd hh:mm');
  } else if (str_(sh.getRange(1, 1).getValue()) === '') {
    sh.getRange(1, 1, 1, COLLAB_HEADERS.length)
      .setValues([COLLAB_HEADERS])
      .setFontWeight('bold')
      .setBackground('#E8F1DE');
    sh.setFrozenRows(1);
  }
  return sh;
}
/** {projId: seenAtMs} across every project this one viewer has ever acked. */
function readCollabSeenMap_(me) {
  var out = {};
  if (!me) return out;
  if (REQ_CACHE_ON_ && SEEN_CACHE_ && SEEN_CACHE_.me === me) return SEEN_CACHE_.map;
  var sh = collabAckSheet_();
  var last = sh.getLastRow();
  if (last < 2) return out;
  var vals = sh.getRange(2, 1, last - 1, COLLAB_HEADERS.length).getValues();
  var meLower = me.toLowerCase();
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    if (str_(r[CA.email - 1]).toLowerCase() !== meLower) continue;
    var seenAt = r[CA.seenAt - 1];
    out[str_(r[CA.projId - 1])] = seenAt instanceof Date ? seenAt.getTime() : 0;
  }
  if (REQ_CACHE_ON_) SEEN_CACHE_ = { me: me, map: out };
  return out;
}
/** Upsert one (project, viewer) pair's Seen At to now. */
function ackCollabProject_(projId, me) {
  if (!projId || !me) return;
  var sh = collabAckSheet_();
  var last = sh.getLastRow();
  var meLower = me.toLowerCase();
  var row = 0;
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 2).getValues();
    for (var i = 0; i < vals.length; i++) {
      if (str_(vals[i][0]) === projId && str_(vals[i][1]).toLowerCase() === meLower) {
        row = 2 + i;
        break;
      }
    }
  }
  if (!row) {
    row = sh.getLastRow() + 1;
    sh.getRange(row, CA.projId).setValue(projId);
    sh.getRange(row, CA.email).setValue(me);
  }
  sh.getRange(row, CA.seenAt).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
}
/**
 * The third leg of the notification bell: projects where the signed-in
 * person is listed as a collaborator (CX.collaborators) and something
 * notifiable has happened since they last looked. "Notifiable" is
 * deliberately narrower than "every edit" — a request or reply posted, a
 * request marked done, a status move, or a priority change (the four events
 * stampProjectEvent_ is called for) — chosen to mirror meaningful milestones
 * rather than pinging on every small field edit, which earlier research this
 * project's notification design drew on flagged as the main way in-app
 * notifications turn into noise people tune out.
 *
 * One notification per project, not per event: CX.lastEventAt/By/Desc only
 * ever holds the single most recent event, so a project that's had five
 * things happen since a collaborator's last visit still surfaces once,
 * describing the latest of them, not five separate entries.
 *
 * Deliberately excludes tickets (a collaborator is a Projects-tab-only
 * concept, per the request that shaped this) and excludes the case where
 * the person who triggered the event IS the collaborator being considered —
 * nobody needs to be told about their own change.
 * @param {string=} me
 */
function readMyCollabNotifications_(me) {
  me = me || userEmail_();
  if (!me) return [];
  var sh = sheet_();
  ensureHelperColumns_(sh);
  var lastRow = sh.getLastRow();
  if (lastRow <= HEADER_ROW) return [];
  var n = lastRow - HEADER_ROW;
  var vals = (REQ_CACHE_ON_ && PROJ_CACHE_ && PROJ_CACHE_.length === n)
    ? PROJ_CACHE_ : sh.getRange(HEADER_ROW + 1, 1, n, CX.lastEventDesc).getValues();
  var seenMap = readCollabSeenMap_(me);
  var meLower = me.toLowerCase();
  // Events per project, read from the Requests tab itself (every post, reply
  // and "marked done" is a dated row there). Reading them from the rows —
  // not only from the single "last event" marker on the Projects tab — means
  // a later event can never overwrite an earlier one for someone who hasn't
  // looked yet, and a later event by the collaborator themselves can't hide
  // what others did before it.
  var evByProj = {};
  var rsh = reqSheet_();
  var rlast = reqLast_(rsh);
  if (rlast >= 2) {
    var rv = reqVals_(rsh, rlast);
    for (var q = 0; q < rv.length; q++) {
      var rr = rv[q];
      var pid = str_(rr[REQ.projId - 1]);
      if (!pid || pid.indexOf('ts:') === 0) continue;       // tickets: no collaborators
      var rnote = str_(rr[REQ.note - 1]);
      var rat = rr[REQ.at - 1];
      if (rat instanceof Date) {
        (evByProj[pid] = evByProj[pid] || []).push({
          at: rat.getTime(), by: str_(rr[REQ.user - 1]),
          ev: str_(rr[REQ.parentId - 1]) ? 'reply' : (str_(rr[REQ.type - 1]) === 'note' ? 'note' : 'request'),
          desc: rnote || '(image attached)' });
      }
      var rdone = rr[REQ.done - 1];
      if (rdone instanceof Date) {
        (evByProj[pid] = evByProj[pid] || []).push({
          at: rdone.getTime(), by: str_(rr[REQ.doneBy - 1]), ev: 'done',
          desc: 'Marked done: ' + (rnote || '(request)') });
      }
    }
  }
  var out = [];
  for (var i = 0; i < n; i++) {
    var row = vals[i];
    var name = str_(row[CX.project - 1]);
    if (!name) continue;
    if (isArchived_(row[CX.status - 1])) continue;
    var collabs = splitEmails_(row[CX.collaborators - 1]);
    if (collabs.indexOf(meLower) === -1) continue;
    var projId = str_(row[CX.id - 1]);
    var seenAt = seenMap[projId] || 0;
    var events = (evByProj[projId] || []).filter(function (e) {
      return e.by.toLowerCase() !== meLower && e.at > seenAt;
    });
    // The marker still carries the things that are not Requests rows (status
    // moves, priority changes). Skip it when it is just the echo of a request
    // event already counted above (same person, within two minutes).
    var mAt = row[CX.lastEventAt - 1];
    var mBy = str_(row[CX.lastEventBy - 1]);
    if (mAt instanceof Date && mBy.toLowerCase() !== meLower && mAt.getTime() > seenAt) {
      var echo = events.some(function (e) {
        return e.by.toLowerCase() === mBy.toLowerCase() && Math.abs(e.at - mAt.getTime()) < 120000;
      });
      if (!echo) events.push({ at: mAt.getTime(), by: mBy, ev: markerEvent_(str_(row[CX.lastEventDesc - 1])),
                               desc: str_(row[CX.lastEventDesc - 1]) });
    }
    if (!events.length) continue;
    events.sort(function (a, b) { return a.at - b.at; });
    var latest = events[events.length - 1];
    out.push({
      id      : 'collab:' + projId,
      projId  : projId,
      project : name,
      note    : latest.desc,
      kind    : 'collab',
      ev      : latest.ev || 'update',
      more    : events.length - 1,
      // Everything that happened since the person last looked, newest first,
      // so the open project can say what changed (the bell row only shows the latest).
      events  : events.slice().reverse().slice(0, 8).map(function (e) {
        return { ev: e.ev || 'update', by: e.by, at: e.at, desc: e.desc };
      }),
      at      : latest.at,
      byWhom  : latest.by
    });
  }
  out.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  return out;
}
/** What kind of change a Projects-tab "last event" text describes. */
function markerEvent_(desc) {
  var d = str_(desc);
  if (/^Status changed/i.test(d)) return 'status';
  if (/^Priority changed/i.test(d)) return 'priority';
  return 'update';
}
/**
 * The bell's "Earlier" list: what already happened in the last EARLIER_DAYS
 * days that concerns this person (their own requests marked done, replies in
 * threads they take part in, mentions, activity on projects they
 * collaborate on, and done notices addressed to them) and that is not
 * unread any more. Derived from the same tabs as the unread rows — nothing
 * extra is stored. A project that still has an unread row is skipped here:
 * the unread row is the one that stands for it until it is opened.
 * @param {string} me
 * @param {Array} current  the unread notification rows (readMyNotifications_)
 */
var EARLIER_DAYS = 7;
var EARLIER_MAX  = 25;
function readMyEarlierNotifications_(me, current) {
  me = (me || userEmail_() || '').toLowerCase();
  if (!me) return [];
  var cutoff = new Date().getTime() - EARLIER_DAYS * 86400000;
  var live = {};
  (current || []).forEach(function (c) { if (c.projId) live[c.projId] = true; });
  var rsh = reqSheet_();
  var rlast = reqLast_(rsh);
  var rv = rlast >= 2 ? reqVals_(rsh, rlast) : [];
  // Projects where I am a collaborator (+ their last-event marker).
  var collab = {}, marker = {};
  var psh = sheet_();
  ensureHelperColumns_(psh);
  var plast = psh.getLastRow();
  if (plast > HEADER_ROW) {
    var pn = plast - HEADER_ROW;
    var pv = (REQ_CACHE_ON_ && PROJ_CACHE_ && PROJ_CACHE_.length === pn)
      ? PROJ_CACHE_ : psh.getRange(HEADER_ROW + 1, 1, pn, CX.lastEventDesc).getValues();
    for (var i = 0; i < pv.length; i++) {
      var pr = pv[i];
      if (!str_(pr[CX.project - 1]) || isArchived_(pr[CX.status - 1])) continue;
      if (splitEmails_(pr[CX.collaborators - 1]).indexOf(me) === -1) continue;
      var pid0 = str_(pr[CX.id - 1]);
      collab[pid0] = true;
      marker[pid0] = { at: pr[CX.lastEventAt - 1], by: str_(pr[CX.lastEventBy - 1]),
                       desc: str_(pr[CX.lastEventDesc - 1]), name: str_(pr[CX.project - 1]) };
    }
  }
  // Threads I take part in (I wrote the entry or a reply under it).
  var mineThread = {};
  rv.forEach(function (r) {
    if (str_(r[REQ.user - 1]).toLowerCase() === me) {
      mineThread[str_(r[REQ.parentId - 1]) || str_(r[REQ.id - 1])] = true;
    }
  });
  var out = [];
  var byProj = {};
  function push_(projId, project, ev, by, at, note) {
    if (!projId || live[projId] || at < cutoff) return;
    var e = { projId: projId, project: project, kind: 'earlier', ev: ev, byWhom: by, at: at, note: note };
    out.push(e);
    (byProj[projId] = byProj[projId] || []).push(e);
  }
  rv.forEach(function (r) {
    var projId = str_(r[REQ.projId - 1]);
    if (!projId) return;
    var project = str_(r[REQ.project - 1]);
    var root = str_(r[REQ.parentId - 1]) || str_(r[REQ.id - 1]);
    var user = str_(r[REQ.user - 1]);
    var note = str_(r[REQ.note - 1]);
    var isTicket = projId.indexOf('ts:') === 0;
    var at = r[REQ.at - 1];
    if (at instanceof Date && user.toLowerCase() !== me) {
      var ev = null;
      if (mentionsEmail_(note, me)) ev = 'mention';
      else if (str_(r[REQ.parentId - 1])) { if (mineThread[root] || (collab[projId] && !isTicket)) ev = 'reply'; }
      else if (collab[projId] && !isTicket) ev = str_(r[REQ.type - 1]) === 'note' ? 'note' : 'request';
      if (ev) push_(projId, project, ev, user, at.getTime(), note || '(image attached)');
    }
    var dn = r[REQ.done - 1];
    if (dn instanceof Date) {
      var by = str_(r[REQ.doneBy - 1]);
      if (by.toLowerCase() !== me &&
          (user.toLowerCase() === me || mineThread[root] || (collab[projId] && !isTicket))) {
        push_(projId, project, user.toLowerCase() === me ? 'mydone' : 'done', by, dn.getTime(), note);
      }
    }
  });
  // Status / priority moves only live in the project's marker cell.
  Object.keys(marker).forEach(function (pid) {
    var m = marker[pid];
    if (!(m.at instanceof Date) || m.by.toLowerCase() === me) return;
    var ev = markerEvent_(m.desc);
    var echo = (byProj[pid] || []).some(function (e) {
      return e.byWhom.toLowerCase() === m.by.toLowerCase() && Math.abs(e.at - m.at.getTime()) < 120000;
    });
    if (!echo) push_(pid, m.name, ev, m.by, m.at.getTime(), m.desc);
  });
  // Done notices addressed to me that I have already seen.
  try {
    var nsh = ss_().getSheetByName(NOTICE_TAB);
    if (nsh) {
      var first = noticeFirstRow_(nsh), nlast = nsh.getLastRow();
      if (nlast >= first) {
        nsh.getRange(first, 1, nlast - first + 1, NOTICE_HEADERS.length).getValues().forEach(function (r) {
          if (str_(r[NT.to - 1]).toLowerCase() !== me || !(r[NT.seen - 1] instanceof Date)) return;
          var nat = r[NT.at - 1];
          if (!(nat instanceof Date)) return;
          push_(str_(r[NT.projId - 1]) || ('notice:' + str_(r[NT.id - 1])), str_(r[NT.request - 1]),
                'notice', str_(r[NT.by - 1]), nat.getTime(), str_(r[NT.text - 1]));
        });
      }
    }
  } catch (eN) { /* notices must never break the board */ }
  out.sort(function (a, b) { return b.at - a.at; });
  out = out.slice(0, EARLIER_MAX);
  out.forEach(function (e, idx) { e.id = 'earlier:' + idx; });
  return out;
}
function safeEarlier_(me, current) {
  try { return readMyEarlierNotifications_(me, current); } catch (e) { return []; }
}
/**
 * True when the note text mentions this person. A mention is the exact text
 * "@their@email" (what the composer's @-picker inserts); a full stop right
 * after it ("ask @a@b.com.") still counts, a longer address that merely
 * starts the same way does not.
 */
function mentionsEmail_(note, email) {
  if (!note || !email) return false;
  var esc = String(email).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('@' + esc + '(?![A-Za-z0-9_%+-]|\\.[A-Za-z0-9])', 'i').test(note);
}
/**
 * The fourth leg of the bell: someone else wrote "@me" in a request, note or
 * reply. One row per project (the latest mention), kind 'mention', id
 * 'mention:<projId>'. It stays until the person opens that project (or
 * dismisses it) — the same per-project "seen" watermark the collaborator
 * notices use (Collab Acks), so opening the project clears both. threadId is
 * the top-level entry the mention sits in, so the open project can highlight it.
 * @param {string=} me
 */
function readMyMentionNotifications_(me) {
  me = (me || userEmail_() || '').toLowerCase();
  if (!me) return [];
  var sh = reqSheet_();
  var last = reqLast_(sh);
  if (last < 2) return [];
  var vals = reqVals_(sh, last);
  var seenMap = readCollabSeenMap_(me);
  var best = {};
  var names = {};
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var projId = str_(r[REQ.projId - 1]);
    if (!projId) continue;
    if (str_(r[REQ.user - 1]).toLowerCase() === me) continue;
    var note = str_(r[REQ.note - 1]);
    if (!mentionsEmail_(note, me)) continue;
    var at = r[REQ.at - 1];
    var atMs = at instanceof Date ? at.getTime() : 0;
    if (atMs <= (seenMap[projId] || 0)) continue;
    if (!best[projId] || atMs >= best[projId].at) {
      best[projId] = {
        id      : 'mention:' + projId,
        projId  : projId,
        project : str_(r[REQ.project - 1]),
        note    : note,
        kind    : 'mention',
        at      : atMs,
        byWhom  : str_(r[REQ.user - 1]),
        threadId: str_(r[REQ.parentId - 1]) || str_(r[REQ.id - 1])
      };
    }
  }
  return Object.keys(best).map(function (k) { return best[k]; })
    .sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
}
/**
 * All three notification legs (readMyDoneRequests_, readMyReplyNotifications_,
 * readMyCollabNotifications_), merged into the single newest-first list the
 * bell actually renders.
 * @param {string=} me
 */
function readMyNotifications_(me) {
  me = me || userEmail_();
  var done = readMyDoneRequests_(me).map(function (x) {
    return { id: x.id, projId: x.projId, project: x.project, note: x.note,
             kind: 'done', at: x.doneAt, byWhom: x.doneBy };
  });
  var replies = readMyReplyNotifications_(me);
  var collab  = readMyCollabNotifications_(me);
  // "Marked done" and "replied" on the same request are one event from the
  // requester's point of view (the typical case: the owner replies AND marks
  // it done). Show one row, not two with the same id — keep kind 'done',
  // surface the reply text as the preview, and flag it so the UI can say
  // "Done + reply".
  var doneById = {};
  done.forEach(function (d) { doneById[d.id] = d; });
  var keptReplies = [];
  replies.forEach(function (rp) {
    var d = doneById[rp.id];
    if (d) {
      d.withReply = true;
      d.replyBy   = rp.byWhom;
      d.note      = rp.note;
      d.at        = Math.max(d.at || 0, rp.at || 0);
    } else {
      keptReplies.push(rp);
    }
  });
  // The same person can be the requester AND a collaborator on a project; the
  // done/reply row already tells them about it. Drop the collaborator row
  // unless something newer happened on that project than the done/reply row
  // covers. (pb_ackProject / pb_ackRequest still clear the collaborator
  // marker so it does not come back after the done/reply row is dismissed.)
  var covered = {};
  done.concat(keptReplies).forEach(function (x) {
    if ((covered[x.projId] || 0) < (x.at || 0)) covered[x.projId] = x.at || 0;
  });
  var mentions = readMyMentionNotifications_(me).concat(safeNotices_(me));
  // A mention also reads as activity on the project: drop the collaborator row
  // when the mention row already covers it.
  var mentionAt = {};
  mentions.forEach(function (m) { mentionAt[m.projId] = Math.max(mentionAt[m.projId] || 0, m.at || 0); });
  var keptCollab = collab.filter(function (c) {
    return (covered[c.projId] || 0) < (c.at || 0) && (mentionAt[c.projId] || 0) < (c.at || 0);
  });
  return done.concat(keptReplies).concat(mentions).concat(keptCollab)
             .sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
}
/**
 * Post an update against a project OR a Tech Support ticket — the thing that
 * replaces "reply-all on the email thread". Appended, never edited (well,
 * except through pb_editRequest — see that function); the note text is
 * whatever the person typed, verbatim, with no guessing or reformatting.
 * Pass parentId to post a reply instead of a new top-level note — it threads
 * under the note it responds to rather than reading as a second, unrelated
 * post. Pass images (already base64-encoded, downscaled client-side) to
 * attach one or more screenshots — a note can be images-only, text-only, or
 * both.
 *
 * Pass asNote:true (top-level posts only — ignored on a reply) to save the
 * entry as a plain note for the project's history instead of a request:
 * REQ.type is set to 'note', and only accounts in NOTE_POSTERS may do this
 * (anyone else gets an error and nothing is saved). A note is not a request — it is skipped by
 * readOpenRequests_ (so it never shows in the board's open-requests column),
 * and the UI shows it with no Done/Reopen/priority controls. Collaborators
 * are still told that a new post happened on the project, same as any other.
 *
 * A ticket id comes in namespaced "ts:<msgId>", same as everywhere else a
 * ticket id crosses this boundary (pb_startTimer, pb_setTicketPriority/
 * Owner/Project) — a ticket has no row on the Projects tab to resolve a
 * "project row" against, so it gets its own lookup branch below instead of
 * `rowOfId_(psh, projId)` throwing "no longer in the sheet" on every single
 * ticket post. Everything downstream of that branch (REQ.projId, threading,
 * Done, priority, images, edit) treats a ticket id as just another opaque
 * id string — pb_getRequests/readLastRequest_/readOpenRequests_ never had
 * to change at all to support this, since they already keyed on whatever
 * string was in REQ.projId rather than assuming it was a real project.
 *
 * Image uploads happen *before* the script lock is taken, deliberately —
 * DriveApp.createFile()/setSharing() are real network round trips that can
 * take a few seconds each, and the lock is shared with every other board
 * action (the 60s poll, anyone else's click). Uploading while holding it
 * would stall the whole board for everyone until the upload finished, and
 * risk exactly the "Lock timeout: another process was holding the lock too
 * long" error on someone else's unrelated request. Only the sheet
 * read/write below actually needs the lock.
 * @param {{id:string, note:string, parentId?:string, asNote?:boolean,
 *          images?:{name:string,mimeType:string,data:string}[]}} req
 * @return the project's (or ticket's) request list, refreshed, so the
 *   caller can render straight from the response without a second round
 *   trip.
 */
function pb_addRequest(req) {
  var projId = str_(req && req.id);
  var note = str_(req && req.note);
  var parentId = str_(req && req.parentId);
  var asNote = !!(req && req.asNote) && !parentId;
  if (asNote && NOTE_POSTERS.indexOf(userEmail_().toLowerCase()) < 0) {
    throw new Error('Only the board admin can post a note. Use Post to send a request.');
  }
  var imagesIn = (req && req.images) || [];
  if (!projId) throw new Error('Pick a project first.');
  if (!note && !imagesIn.length) throw new Error('Write something, or attach an image, before posting.');
  var newId = newRowId_(req);
  if (reqRowOfId_(reqSheet_(), newId)) return pb_getRequests({ id: projId });   // already added
  var uploaded = imagesIn.map(uploadRequestImage_);
  return lock_(function () {
    var sh = reqSheet_();
    // Again under the lock: the first try may have been saved while this one waited.
    if (reqRowOfId_(sh, newId)) return pb_getRequests({ id: projId });
    if (parentId) {
      // A reply must point at a real entry on the same project/ticket —
      // otherwise a stale id (the note it was replying to got... nothing,
      // Requests rows are never deleted, but belt and suspenders) would
      // thread it under nothing, or worse, under a different one's note.
      var prow = reqRowOfId_(sh, parentId);
      if (!prow || str_(sh.getRange(prow, REQ.projId).getValue()) !== projId) {
        throw new Error('That request is no longer here to reply to.');
      }
    }
    var pname;
    if (projId.indexOf('ts:') === 0) {
      var tsh = tsTab_();
      var trow = tsh ? tsRowOfMsgId_(tsh, projId.replace(/^ts:/, '')) : 0;
      if (!trow) throw new Error('That ticket is no longer in the Tech Support tab.');
      pname = str_(tsh.getRange(trow, TSB.subject).getValue()) || '(ticket)';
    } else {
      var psh = sheet_();
      ensureHelperColumns_(psh);
      var projRow = rowOfId_(psh, projId);
      if (!projRow) throw new Error('That project is no longer in the sheet.');
      pname = str_(psh.getRange(projRow, CX.project).getValue());
    }
    var me = userEmail_() || 'unknown';
    var row = sh.getLastRow() + 1;
    var postedAt = new Date();
    addRow_(sh, row, function () {
    sh.getRange(row, REQ.projId).setValue(projId);
    sh.getRange(row, REQ.project).setValue(cellText_(pname));
    sh.getRange(row, REQ.user).setValue(me);
    sh.getRange(row, REQ.at).setValue(cellTime_(postedAt)).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(row, REQ.note).setValue(cellText_(note));
    if (parentId) sh.getRange(row, REQ.parentId).setValue(parentId);
    if (uploaded.length) sh.getRange(row, REQ.images).setValue(JSON.stringify(uploaded));
    // "Post as note": a plain history entry, not a request — see REQ.type.
    if (asNote) sh.getRange(row, REQ.type).setValue('note');
    sh.getRange(row, REQ.id).setValue(newId);                     // last: this marks the row as complete
    });
    // Collaborator notification — a real project (not a ticket, per the
    // rule at readMyCollabNotifications_) just got a new request or reply.
    // `projRow`/`psh` are only resolved in the non-ticket branch above, so
    // this only ever runs there.
    if (projId.indexOf('ts:') !== 0) {
      stampProjectEvent_(psh, projRow, me, note || (uploaded.length ? '(image attached)' : ''));
    }
    SpreadsheetApp.flush();
    return pb_getRequests({ id: projId });
  });
}
/**
 * Mark (or unmark) one Request entry done. The one deliberate exception to
 * "Requests is append-only" (see the rule in the project notes) — this
 * never touches what anyone actually wrote, only whether the note is
 * considered resolved. Works on any entry id; the UI only really surfaces
 * this for top-level notes; a reply marked done just shows as resolved in
 * place, no special handling needed.
 * @param {{id:string, done:boolean}} req
 * @return the project's request list, refreshed.
 */
function pb_setRequestDone(req) {
  return lock_(function () {
    var id = str_(req && req.id);
    if (!id) throw new Error('Missing id.');
    var sh = reqSheet_();
    var row = reqRowOfId_(sh, id);
    if (!row) throw new Error('That note is no longer here.');
    var projId = str_(sh.getRange(row, REQ.projId).getValue());
    if (req && req.done) {
      var me = userEmail_() || 'unknown';
      sh.getRange(row, REQ.done).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
      sh.getRange(row, REQ.doneBy).setValue(me);
      // Collaborator notification — only on marking done (not on reopening),
      // and only for a real project, same "no tickets" rule as pb_addRequest.
      if (projId.indexOf('ts:') !== 0) {
        var psh = sheet_();
        ensureHelperColumns_(psh);
        var projRow = rowOfId_(psh, projId);
        if (projRow) {
          var noteText = str_(sh.getRange(row, REQ.note).getValue());
          stampProjectEvent_(psh, projRow, me, 'Marked done: ' + (noteText || '(request)'));
        }
      }
    } else {
      sh.getRange(row, REQ.done).clearContent();
      sh.getRange(row, REQ.doneBy).clearContent();
    }
    SpreadsheetApp.flush();
    return pb_getRequests({ id: projId });
  });
}
/**
 * Set (or clear) the priority on one request entry. Priority only exists to
 * order the board's nudge panel (see readOpenRequests_) — there's no lane
 * concept for a request the way there is for a project or ticket, so the
 * accepted values are just the plain E/1/2/3 ramp; no Parking Lot code, and
 * nothing here moves anything anywhere. Works on any entry id, same as
 * pb_setRequestDone, though the UI only ever surfaces this for top-level
 * notes — a reply's priority wouldn't mean anything, since only top-level
 * entries show up in the nudge panel.
 * @param {{id:string, value:string}} req
 * @return the project's request list, refreshed.
 */
function pb_setRequestPriority(req) {
  return lock_(function () {
    var id = str_(req && req.id);
    if (!id) throw new Error('Missing id.');
    var v = str_(req && req.value).toUpperCase();
    if (v !== '' && v !== '1' && v !== '2' && v !== '3' && v !== 'E') {
      throw new Error('Not a valid request priority.');
    }
    var sh = reqSheet_();
    var row = reqRowOfId_(sh, id);
    if (!row) throw new Error('That request is no longer here.');
    var projId = str_(sh.getRange(row, REQ.projId).getValue());
    var oldPrio = str_(sh.getRange(row, REQ.priority).getValue()).toUpperCase();
    sh.getRange(row, REQ.priority).setValue(v);
    SpreadsheetApp.flush();
    if (v === 'E' && oldPrio !== 'E') {
      var noteText = str_(sh.getRange(row, REQ.note).getValue());
      sendEmergencyMail_('request', noteText.slice(0, 80), str_(sh.getRange(row, REQ.project).getValue()), noteText);
    }
    return pb_getRequests({ id: projId });
  });
}
/**
 * Edit the text and/or image set of one Request entry — the second
 * deliberate exception to "Requests is append-only" (the first is
 * pb_setRequestDone). Restricted to the entry's own author: nobody else's
 * words get silently rewritten out from under them, even to fix a typo on
 * their behalf — anyone else who wants to say something posts a reply
 * instead. Stamps Edited At so the change is visible in the UI (a small
 * "(edited)" tag) rather than silently rewriting history; no prior version
 * of the text is kept anywhere, so this really does overwrite it — unlike
 * Done, there's no way to see what it said before.
 *
 * `images` accepts a mix of the two shapes the composer's edit mode can
 * produce: an existing attachment left untouched (already has a `url`,
 * passed straight through, never re-uploaded) and a brand-new paste/pick
 * (has base64 `data`, uploaded exactly like pb_addRequest). Uploads happen
 * before the lock for the same reason as pb_addRequest — DriveApp calls are
 * slow network round trips that shouldn't stall the lock for everyone else.
 * @param {{id:string, note:string, images?:Array}} req
 * @return the project's request list, refreshed.
 */
function pb_editRequest(req) {
  var id = str_(req && req.id);
  if (!id) throw new Error('Missing id.');
  var note = str_(req && req.note);
  var imagesIn = (req && req.images) || [];
  if (!note && !imagesIn.length) throw new Error('Write something, or attach an image, before saving.');
  var finalImages = imagesIn.map(function (img) {
    return img && img.data ? uploadRequestImage_(img) : img;
  });
  return lock_(function () {
    var sh = reqSheet_();
    var row = reqRowOfId_(sh, id);
    if (!row) throw new Error('That request is no longer here.');
    var author = str_(sh.getRange(row, REQ.user).getValue());
    var me = userEmail_() || 'unknown';
    if (author !== me) throw new Error('You can only edit your own requests.');
    var projId = str_(sh.getRange(row, REQ.projId).getValue());
    sh.getRange(row, REQ.note).setValue(cellText_(note));
    if (finalImages.length) {
      sh.getRange(row, REQ.images).setValue(JSON.stringify(finalImages));
    } else {
      sh.getRange(row, REQ.images).clearContent();
    }
    sh.getRange(row, REQ.editedAt).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
    SpreadsheetApp.flush();
    return pb_getRequests({ id: projId });
  });
}
/**
 * Delete one row of any tab even when a filter on the tab hides it.
 * Apps Script silently does nothing when asked to delete a row that a sheet
 * filter hides (found 2026-12-06: Delete on the board "worked" but the row
 * stayed). So when the row is hidden, the filter is taken off, the row is
 * deleted, and the same filter (range and conditions) is put back.
 */
function deleteRequestRow_(sh, row) {
  var f = sh.getFilter();
  if (!f || !sh.isRowHiddenByFilter(row)) { sh.deleteRow(row); return; }
  var rng = f.getRange();
  var r0 = rng.getRow(), c0 = rng.getColumn(), nr = rng.getNumRows(), nc = rng.getNumColumns();
  var crit = {};
  for (var c = c0; c < c0 + nc; c++) {
    var cr = f.getColumnFilterCriteria(c);
    if (cr) crit[c] = cr;
  }
  f.remove();
  try {
    sh.deleteRow(row);
  } finally {
    var nf = sh.getRange(r0, c0, Math.min(nr, sh.getMaxRows() - r0 + 1), nc).createFilter();
    Object.keys(crit).forEach(function (k) { nf.setColumnFilterCriteria(Number(k), crit[k]); });
  }
}
/**
 * Delete one of your OWN requests (or notes) for good — for the "I posted it
 * and realised I don't need it" case. The row is removed from the Requests
 * tab. Only allowed when ALL of these hold, enforced here and not just in
 * the UI: you are the author, it is a top-level entry (not a reply), nobody
 * has replied under it, and it is not marked done. If the project's "last
 * event" marker is just the echo of this very post, it is cleared too so
 * collaborators are not nudged about something that no longer exists.
 * @param {{id:string}} req
 * @return the project's request list, refreshed.
 */
function pb_deleteRequest(req) {
  return lock_(function () {
    var id = str_(req && req.id);
    if (!id) throw new Error('Missing id.');
    var sh = reqSheet_();
    var row = reqRowOfId_(sh, id);
    if (!row) return pb_getBoard();                              // already deleted (sent twice)
    var me = userEmail_() || 'unknown';
    var rowVals = sh.getRange(row, 1, 1, REQ_HEADERS.length).getValues()[0];
    if (str_(rowVals[REQ.user - 1]) !== me) throw new Error('You can only delete your own requests.');
    if (str_(rowVals[REQ.parentId - 1])) throw new Error('A reply cannot be deleted.');
    if (rowVals[REQ.done - 1] instanceof Date) throw new Error('A request that is marked done cannot be deleted.');
    var last = sh.getLastRow();
    if (last >= 2) {
      var parents = sh.getRange(2, REQ.parentId, last - 1, 1).getValues();
      for (var i = 0; i < parents.length; i++) {
        if (str_(parents[i][0]) === id) throw new Error('This request already has a reply, so it cannot be deleted.');
      }
    }
    var projId = str_(rowVals[REQ.projId - 1]);
    var noteText = str_(rowVals[REQ.note - 1]);
    if (projId.indexOf('ts:') !== 0) {
      var psh = sheet_();
      ensureHelperColumns_(psh);
      var projRow = rowOfId_(psh, projId);
      if (projRow) {
        var mBy = str_(psh.getRange(projRow, CX.lastEventBy).getValue());
        var mDesc = str_(psh.getRange(projRow, CX.lastEventDesc).getValue());
        if (mBy === me && mDesc === (noteText || '(image attached)')) {
          psh.getRange(projRow, CX.lastEventAt).clearContent();
          psh.getRange(projRow, CX.lastEventBy).clearContent();
          psh.getRange(projRow, CX.lastEventDesc).clearContent();
        }
      }
    }
    deleteRequestRow_(sh, row);
    SpreadsheetApp.flush();
    return pb_getRequests({ id: projId });
  });
}
/**
 * Acknowledge one notification — a "your request was marked done", a
 * "someone replied to your thread", or a "collaborator activity" one —
 * dismissing it from the header bell. The first two read the same
 * REQ.ackAt watermark on the entry named by `id` (the done entry itself, or
 * the top-level entry a reply notification is keyed on — see
 * readMyReplyNotifications_), so one ack clears whichever of the two is
 * currently showing for it; only the entry's own author can ack it (same
 * ownership check as pb_editRequest), since the ack is a personal "I've
 * seen this", not a team action like Done itself. A collaborator
 * notification is keyed differently — `id` comes in as `"collab:<projId>"` —
 * and acks by upserting this viewer's own row in the Collab Acks tab (see
 * ackCollabProject_) rather than touching anything on the Requests tab.
 * Silently no-ops rather than throwing if there's nothing to acknowledge,
 * since a slightly stale bell dropdown (someone else already acted, or it
 * raced with a reopen) shouldn't surface an error for what's ultimately a
 * harmless click.
 * @param {{id:string}} req
 * @return the full board, refreshed — the bell's count comes from
 *   board.myNotifications, not from any one project's request list.
 */
function pb_ackRequest(req) {
  return lock_(function () {
    var id = str_(req && req.id);
    if (!id) throw new Error('Missing id.');
    var me = userEmail_();
    if (id.indexOf('notice:') === 0) {
      ackNotices_(me, function (nid) { return nid === id.replace(/^notice:/, ''); });
      return pb_getBoard();
    }
    if (id.indexOf('collab:') === 0 || id.indexOf('mention:') === 0) {
      if (me) ackCollabProject_(id.replace(/^(collab|mention):/, ''), me);
      return pb_getBoard();
    }
    var one = {}; one[id] = true;
    ackThreadsForMe_(one, me);
    // Also clear the collaborator marker for that entry's project, so a
    // collaborator row hidden behind this done/reply row does not resurface.
    var arow = reqRowOfId_(reqSheet_(), id);
    if (arow && me) {
      var apid = str_(reqSheet_().getRange(arow, REQ.projId).getValue());
      // Not when an unread mention sits on this project: the shared "seen"
      // marker would silently clear it too. Opening the project does that.
      var hasMention = readMyMentionNotifications_(me).some(function (m) { return m.projId === apid; });
      if (!hasMention) {
        readMyCollabNotifications_(me).forEach(function (c) {
          if (c.projId === apid) ackCollabProject_(apid, me);
        });
      }
    }
    return pb_getBoard();
  });
}
/**
 * Stamp REQ.ackAt = now on every Requests row that (a) the caller authored and
 * (b) is either one of the given ids or a reply directly under one of them.
 * One scan, shared by pb_ackRequest, pb_ackAllRequests and pb_ackProject.
 * A participant who isn't the thread's starter has no top-level row of their
 * own to hold a watermark, so their own replies in the thread carry it
 * (readMyReplyNotifications_ takes the max over all of them). Rows authored by
 * anyone else are never touched — the ack is a personal "I've seen this".
 * @param {Object<string,boolean>} ids  set of top-level/entry ids
 * @param {string} me
 */
function ackThreadsForMe_(ids, me) {
  if (!me || !Object.keys(ids).length) return;
  var sh = reqSheet_();
  var last = sh.getLastRow();
  if (last < 2) return;
  var vals = sh.getRange(2, 1, last - 1, REQ_HEADERS.length).getValues();
  var now = new Date();
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    if (str_(r[REQ.user - 1]) !== me) continue;
    if (ids[str_(r[REQ.id - 1])] || ids[str_(r[REQ.parentId - 1])]) {
      sh.getRange(2 + i, REQ.ackAt).setValue(cellTime_(now)).setNumberFormat('yyyy-mm-dd hh:mm');
    }
  }
  SpreadsheetApp.flush();
}
/**
 * Opening a project counts as having seen what's new on it: acks every
 * notification the caller currently has for that project (done / reply /
 * collaborator) in one call. The frontend snapshots the unread thread ids
 * BEFORE calling this so it can still highlight them inside the open project.
 * @param {{projId:string}} req
 * @return the full board, refreshed.
 */
function pb_ackProject(req) {
  return lock_(function () {
    var projId = str_(req && req.projId);
    var me = userEmail_();
    if (!projId || !me) return pb_getBoard();
    var ids = {};
    readMyNotifications_(me).forEach(function (x) {
      if (x.projId !== projId) return;
      if (x.kind === 'notice') ackNotices_(me, function (nid, pid) { return pid === projId; });
      else if (x.kind === 'collab' || x.kind === 'mention') ackCollabProject_(projId, me);
      else ids[x.id] = true;
    });
    ackThreadsForMe_(ids, me);
    // A collaborator row may be hidden behind a done/reply row for the same
    // project (see readMyNotifications_) — clear it too.
    readMyCollabNotifications_(me).forEach(function (c) {
      if (c.projId === projId) ackCollabProject_(projId, me);
    });
    return pb_getBoard();
  });
}
/**
 * Acknowledge every one of the caller's own notifications at once — "marked
 * done", "someone replied", and collaborator activity alike — the bell
 * dropdown's "Mark all read". Computes the same three lists the bell itself
 * renders (readMyDoneRequests_, readMyReplyNotifications_,
 * readMyCollabNotifications_) and acks whichever rows/pairs they point at,
 * rather than re-deriving the notification logic a second time here.
 */
function pb_ackAllRequests() {
  return lock_(function () {
    var me = userEmail_();
    if (!me) return pb_getBoard();
    var ids = {};
    readMyDoneRequests_(me).forEach(function (x) { ids[x.id] = true; });
    readMyReplyNotifications_(me).forEach(function (x) { ids[x.id] = true; });
    ackThreadsForMe_(ids, me);
    readMyCollabNotifications_(me).forEach(function (x) {
      ackCollabProject_(x.projId, me);
    });
    readMyMentionNotifications_(me).forEach(function (x) {
      ackCollabProject_(x.projId, me);
    });
    ackNotices_(me, function () { return true; });
    return pb_getBoard();
  });
}
/**
 * Minutes per project id, counting only finished entries, plus the
 * caller's currently running entry if there is one.
 */
function summarise_(entries, me) {
  var totals = {};
  var running = null;
  entries.forEach(function (e) {
    if (!e.projId) return;
    if (e.end) {
      totals[e.projId] = (totals[e.projId] || 0) + e.minutes;
    } else if (e.user === me) {
      running = e;
    }
  });
  return { totals: totals, running: running };
}
/**
 * Start timing a project. Any timer already running for this user is
 * stopped first, so a person can never double-count their own time.
 *
 * A ticket linked to a project (see pb_setTicketProject) redirects here: the
 * log entry is written against the PROJECT's id, not the ticket's, so the
 * time — and its dollar value — shows up on the project, which is the whole
 * point of linking one to the other. The ticket falls back to logging under
 * itself if the link points at a project that's since been deleted, rather
 * than failing the timer start outright.
 */
function pb_startTimer(req) {
  return lock_(function () {
    var me = userEmail_() || 'unknown';
    var sh = logSheet_();
    var projId = str_(req && req.projId);
    if (!projId) throw new Error('Pick something to track first.');
    var newId = newRowId_(req);
    if (readLog_().some(function (e) { return e.id === newId; })) return pb_getBoard();   // already started
    // The name written to the log row, for readability. Tickets and projects
    // are looked up differently but stored the same way.
    var pname;
    var entity = '';      // CT/CTG stamped onto the log row, blank if not tied to a project
    var viaTicket = '';   // note left on the log row when a ticket redirected here
    if (projId.indexOf('ts:') === 0) {
      var tsh = tsTab_();
      var trow = tsh ? tsRowOfMsgId_(tsh, projId.replace(/^ts:/, '')) : 0;
      if (!trow) throw new Error('That ticket is no longer in the Tech Support tab.');
      var ticketSubject = str_(tsh.getRange(trow, TSB.subject).getValue()) || '(ticket)';
      var linkedId = str_(tsh.getRange(trow, TSB.projId).getValue());
      var redirected = false;
      if (linkedId) {
        var lpsh = sheet_();
        ensureHelperColumns_(lpsh);
        var lprow = rowOfId_(lpsh, linkedId);
        if (lprow) {
          projId = linkedId;
          pname = str_(lpsh.getRange(lprow, CX.project).getValue());
          entity = str_(lpsh.getRange(lprow, CX.entity).getValue());
          viaTicket = 'via ticket: ' + ticketSubject;
          redirected = true;
        }
        // Linked project no longer exists — fall through and track the
        // ticket itself instead of blocking the timer entirely.
      }
      // An unlinked ticket has no CT/CTG of its own — entity stays blank,
      // never guessed from the ticket's subject or sender.
      if (!redirected) pname = ticketSubject;
    } else {
      var psh = sheet_();
      ensureHelperColumns_(psh);
      var prow = rowOfId_(psh, projId);
      if (!prow) throw new Error('That project is no longer in the sheet.');
      pname = str_(psh.getRange(prow, CX.project).getValue());
      entity = str_(psh.getRange(prow, CX.entity).getValue());
    }
    // Close out anything already running for this user.
    var open = readLog_().filter(function (e) { return !e.end && e.user === me; });
    var now = new Date();
    open.forEach(function (e) {
      sh.getRange(e.row, LOG.end).setValue(cellTime_(now));
      sh.getRange(e.row, LOG.minutes).setValue(minutesBetween_(e.start, now.getTime()));
    });
    var row = sh.getLastRow() + 1;
    sh.getRange(row, LOG.id).setValue(newId);
    sh.getRange(row, LOG.projId).setValue(projId);
    sh.getRange(row, LOG.project).setValue(cellText_(pname));
    sh.getRange(row, LOG.user).setValue(me);
    sh.getRange(row, LOG.start).setValue(cellTime_(now));
    sh.getRange(row, LOG.start).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(row, LOG.end).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(row, LOG.entity).setValue(entity);
    if (viaTicket) sh.getRange(row, LOG.note).setValue(viaTicket);
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Start an ad-hoc timer that isn't tied to any project or ticket. The entry
 * lands in the Work Log with an "adhoc-" id that nothing on the board
 * references, so it appears only there. Same single-running-timer rule as
 * everything else: this stops whatever was running first.
 * @param {{label:string}} req
 */
function pb_startAdhoc(req) {
  return lock_(function () {
    var me = userEmail_() || 'unknown';
    var sh = logSheet_();
    var label = str_(req && req.label);
    if (!label) throw new Error('Give the timer a short description first.');
    var newId = newRowId_(req);
    if (readLog_().some(function (e) { return e.id === newId; })) return pb_getBoard();   // already started
    var now = new Date();
    var open = readLog_().filter(function (e) { return !e.end && e.user === me; });
    open.forEach(function (e) {
      sh.getRange(e.row, LOG.end).setValue(cellTime_(now));
      sh.getRange(e.row, LOG.minutes).setValue(minutesBetween_(e.start, now.getTime()));
    });
    var row = sh.getLastRow() + 1;
    sh.getRange(row, LOG.id).setValue(newId);
    sh.getRange(row, LOG.projId).setValue('adhoc-' + uuid_());
    sh.getRange(row, LOG.project).setValue(cellText_(label));
    sh.getRange(row, LOG.user).setValue(me);
    sh.getRange(row, LOG.start).setValue(cellTime_(now));
    sh.getRange(row, LOG.start).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(row, LOG.end).setNumberFormat('yyyy-mm-dd hh:mm');
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Post a note to a project's or ticket's Request feed, but only when
 * there's an actual project/ticket id to post it against — an ad-hoc timer
 * ("adhoc-...") has nothing real to attach a request entry to, so that one
 * is silently skipped rather than posting against a made-up project. A
 * ticket id ("ts:...") used to be skipped here too, back when tickets had
 * no Requests thread of their own — now that pb_addRequest accepts them,
 * an unlinked ticket's timer-stop note posts to the ticket's own thread
 * exactly like a project's would (a linked ticket's time entry already
 * carries the linked project's id by the time it gets here, per
 * pb_startTimer's redirect, so that case was already covered). Never
 * throws: a failed request post shouldn't ever block the Work Log write
 * that's already succeeded.
 */
function maybePostRequest_(projId, note) {
  if (!note) return;
  if (!projId || projId.indexOf('adhoc-') === 0) return;
  try { pb_addRequest({ id: projId, note: note }); }
  catch (e) { console.warn('Could not post request note: ' + (e && e.message)); }
}
/**
 * Stop the caller's running timer. No-op if nothing is running. A note typed
 * into the timer bar while it was running is only ever written here, at
 * stop time — there's no separate "save while running" path; the note field
 * is just a plain input the whole time it's running, and whatever's in it
 * when Stop is clicked is what gets recorded, both to the Work Log row and
 * (if it's actually new text) to the project's Request feed.
 */
function pb_stopTimer(req) {
  return lock_(function () {
    var me = userEmail_() || 'unknown';
    var sh = logSheet_();
    var now = new Date();
    var reqNote = req && str_(req.note);
    var open = readLog_().filter(function (e) { return !e.end && e.user === me; });
    open.forEach(function (e) {
      sh.getRange(e.row, LOG.end).setValue(cellTime_(now));
      sh.getRange(e.row, LOG.minutes).setValue(minutesBetween_(e.start, now.getTime()));
      if (reqNote) {
        sh.getRange(e.row, LOG.note).setValue(cellText_(reqNote));
        if (reqNote !== e.note) maybePostRequest_(e.projId, reqNote);
      }
    });
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Discard the caller's running timer without recording any time.
 */
function pb_cancelTimer() {
  return lock_(function () {
    var me = userEmail_() || 'unknown';
    var sh = logSheet_();
    var open = readLog_().filter(function (e) { return !e.end && e.user === me; });
    // Delete bottom-up so earlier row numbers stay valid.
    open.sort(function (a, b) { return b.row - a.row; })
        .forEach(function (e) { deleteRequestRow_(sh, e.row); });
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/** Whole minutes between two epoch millis, never negative. */
function minutesBetween_(startMs, endMs) {
  if (!startMs || !endMs) return 0;
  return Math.max(0, Math.round((endMs - startMs) / 60000));
}
/**
 * Archive a project: set its status to Archived so it leaves the board.
 * Its Work Log history is untouched — time already logged stays counted.
 * @param {{id:string}} req
 */
function pb_archiveProject(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var row = rowOfId_(sh, req.id);
    if (!row) throw new Error('That project is no longer in the sheet — it may have been deleted.');
    sh.getRange(row, CX.status).setValue(ARCHIVED);
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Bring an archived project back. It returns to Done, which is where it was
 * archived from, rather than guessing at some earlier status.
 * @param {{id:string, status:string=}} req
 */
function pb_restoreProject(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var row = rowOfId_(sh, req.id);
    if (!row) throw new Error('That project is no longer in the sheet — it may have been deleted.');
    var back = str_(req && req.status);
    if (LANES.indexOf(back) < 0) back = 'Done';
    sh.getRange(row, CX.status).setValue(back);
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/* ------------------------------------------------------------- talk flags */
/** Split a _talk cell into a list of emails. */
function talkList_(v) {
  return str_(v).split(',').map(function (s) { return s.trim().toLowerCase(); })
                .filter(function (s) { return s; });
}
/** True if this user has flagged the row. */
function hasTalk_(cellValue, me) {
  if (!me) return false;
  return talkList_(cellValue).indexOf(me.toLowerCase()) >= 0;
}
/**
 * Toggle the "talk about" flag on a project, for the calling user only.
 * The cell holds a comma-separated list of emails, so several people can
 * flag the same project without seeing each other's marks.
 * @param {{id:string, on:boolean}} req
 */
function pb_toggleTalk(req) {
  return lock_(function () {
    var me = (userEmail_() || '').toLowerCase();
    if (!me) throw new Error("Couldn't tell who you are, so the flag can't be saved.");
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var row = rowOfId_(sh, req.id);
    if (!row) throw new Error('That project is no longer in the sheet — it may have been deleted.');
    var cell = sh.getRange(row, CX.talk);
    var list = talkList_(cell.getValue());
    var at   = list.indexOf(me);
    var want = !!(req && req.on);
    if (want && at < 0) list.push(me);
    if (!want && at >= 0) list.splice(at, 1);
    cell.setValue(list.join(', '));
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/* ------------------------------------------------------------- hourly rate */
/** The board-wide hourly rate. 0 means "not set", and hides money entirely. */
function mayRate_() { return RATE_ADMINS.indexOf(userEmail_().toLowerCase()) >= 0; }
/** The rate for this person: 0 when he or she may not see it. */
function getRate_() {
  return RATE_VIEWERS.indexOf(userEmail_().toLowerCase()) >= 0 ? realRate_() : 0;
}
/** The rate itself. Never send this to the page, use getRate_(). */
function realRate_() {
  try {
    var v = PropertiesService.getScriptProperties().getProperty(RATE_KEY);
    var n = parseFloat(v);
    return isNaN(n) || n < 0 ? DEFAULT_RATE : n;
  } catch (e) {
    return DEFAULT_RATE;
  }
}
/**
 * Set the hourly rate used to value all logged time, past and future.
 * @param {{rate:number|string}} req
 */
function pb_setRate(req) {
  if (!mayRate_()) throw new Error('Only the owner of the board can change the hourly rate.');
  return lock_(function () {
    var raw = req && req.rate;
    var n = parseFloat(String(raw === null || raw === undefined ? '' : raw).replace(/[^0-9.\-]/g, ''));
    if (isNaN(n)) throw new Error('That rate is not a number.');
    if (n < 0)    throw new Error('The rate cannot be negative.');
    if (n > 100000) throw new Error('That rate looks like a typo — keep it under 100,000.');
    // Two decimals is as fine as money gets.
    n = Math.round(n * 100) / 100;
    PropertiesService.getScriptProperties().setProperty(RATE_KEY, String(n));
    return pb_getBoard();
  });
}
/* ---------------------------------------------------------- tech support */
/**
 * The Tech Support tab, or null if it doesn't exist yet (Mail.gs creates it).
 * Ensures the board-owned Priority, Owner, Project and _projId columns
 * (M-P) are present and headed.
 */
function tsTab_() {
  var ss = ss_();
  var sh = ss.getSheetByName(TS_TAB_NAME);
  if (!sh) return null;
  if (FAST_) return sh;
  if (sh.getMaxColumns() >= TSB.projId && !onceAnHour_('tickets')) return sh;
  // Add each header if it's not there yet. Never touch anything else.
  ensureTsHeader_(sh, TSB.priority, TS_PRIO_HEADER);
  ensureTsHeader_(sh, TSB.owner, TS_OWNER_HEADER);
  ensureTsHeader_(sh, TSB.projName, TS_PROJECT_HEADER);
  ensureTsHeader_(sh, TSB.projId, TS_PROJID_HEADER);
  sh.hideColumns(TSB.projId);
  return sh;
}
function ensureTsHeader_(sh, col, header) {
  if (str_(sh.getRange(1, col).getValue()) === header) return;
  if (sh.getMaxColumns() < col) {
    sh.insertColumnsAfter(sh.getMaxColumns(), col - sh.getMaxColumns());
  }
  sh.getRange(1, col).setValue(header).setFontWeight('bold');
}
/**
 * Open tickets as card-shaped objects. Only rows whose Done box is unticked
 * are returned — resolved tickets leave the board.
 */
function readTickets_(rateMinutes) {
  var rateNow = rateMinutes ? realRate_() : 0;
  var sh = tsTab_();
  if (!sh) return [];
  var last = sh.getLastRow();
  if (last < 2) return [];
  var n    = last - 1;
  var vals = sh.getRange(2, 1, n, TSB.projId).getValues();
  // Open and Link are written as real =HYPERLINK(url,"label") formulas (see
  // Mail.gs's ts_writeRows_ and pb_addTicket below) — getValues() above only
  // ever returns a formula cell's *computed display value*, i.e. the label
  // ("open"/"Sheet"/"link"), never the formula text or the URL itself.
  // getFormulas() is the only SpreadsheetApp read that exposes the literal
  // "=HYPERLINK(...)" text ts_openUrl_ needs to regex the URL back out of —
  // this bit the ticket's own Link button specifically, since unlike Open it
  // has no id to rebuild the URL from if the regex comes up empty.
  var openFormulas, linkFormulas;
  if (FAST_) {
    if (!FAST_LINKS_) FAST_LINKS_ = fastLinkCells_();
    var fcol = function (c) {
      return vals.map(function (x, k) { var v = str_((FAST_LINKS_.tickets[k + 1] || [])[c]); return [v.charAt(0) === '=' ? v : '']; });
    };
    linkFormulas = fcol(0); openFormulas = fcol(1);
  } else {
    openFormulas = sh.getRange(2, TSB.open, n, 1).getFormulas();
    linkFormulas = sh.getRange(2, TSB.link, n, 1).getFormulas();
  }
  var out = [];
  var aliasMap = safeAliasMap_();
  for (var i = 0; i < n; i++) {
    var row = vals[i];
    var msgId = str_(row[TSB.msgId - 1]);
    var subject = str_(row[TSB.subject - 1]);
    if (!msgId && !subject) continue;          // blank row
    var done = row[TSB.done - 1] === true;
    if (done) continue;                        // only open tickets on the board
    out.push({
      id       : 'ts:' + msgId,                // namespaced so it can't collide with project ids
      msgId    : msgId,
      row      : 2 + i,
      isTicket : true,
      project  : subject || '(no subject)',
      status   : TS_LANE,
      priority : normPriority_(row[TSB.priority - 1]),
      owner    : str_(row[TSB.owner - 1]),
      linkedProjectId   : str_(row[TSB.projId - 1]),
      linkedProjectName : str_(row[TSB.projName - 1]),
      from     : str_(row[TSB.from - 1]),
      email    : str_(row[TSB.email - 1]),
      // Whose Google login this ticket belongs to: the person someone picked
      // for this sender address (Email Aliases tab), else the sender itself.
      askerEmail: aliasMap[bareEmail_(row[TSB.email - 1])] || bareEmail_(row[TSB.email - 1]),
      askerLinked: !!aliasMap[bareEmail_(row[TSB.email - 1])],
      message  : str_(row[TSB.message - 1]),
      received : row[TSB.received - 1] instanceof Date ? row[TSB.received - 1].getTime() : null,
      notes    : str_(row[TSB.notes - 1]),
      // Formula text when the cell is a real formula, else the plain cell
      // value (a bare pasted URL, or nothing) — same fallback shape
      // ts_openUrl_ itself already expects.
      openUrl  : ts_openUrl_(openFormulas[i][0] || row[TSB.open - 1], msgId),
      linkUrl  : ts_openUrl_(linkFormulas[i][0] || row[TSB.link - 1], ''),
      minutes  : rateMinutes ? (rateMinutes['ts:' + msgId] || 0) : 0,
      spent    : rateMinutes ? Math.round((rateMinutes['ts:' + msgId] || 0) / 60 * rateNow) : 0
    });
  }
  // Newest ticket first, matching the tab's own order.
  out.sort(function (a, b) { return (b.received || 0) - (a.received || 0); });
  return out;
}
/**
 * Automatic alert to the tech support address when something is set to
 * Emergency (a request, a ticket or a project card, new or changed). Called
 * only when the priority actually becomes Emergency, so re-saving an
 * Emergency item does not send again. Never throws: a mail problem must not
 * undo or block the save, it is only written to the execution log.
 * @param {string} kind    'request' | 'ticket' | 'project'
 * @param {string} title   short title shown in the subject
 * @param {string} project project name, or ''
 * @param {string} text    the request / ticket text, or ''
 */
function sendEmergencyMail_(kind, title, project, text) {
  try {
    var by = userEmail_() || 'unknown';
    var url = '';
    url = PAGES_URL;
    var t = str_(title).replace(/\s+/g, ' ').trim() || '(no title)';
    var body = by + ' set a ' + kind + ' to Emergency.\n\n' +
      (project ? 'Project: ' + project + '\n' : '') +
      'Title: ' + t +
      (str_(text) ? '\n\n' + str_(text).slice(0, 1500) : '') +
      (url ? '\n\nOpen the board: ' + url : '');
    GmailApp.sendEmail(EMERGENCY_TO, 'EMERGENCY: ' + t.slice(0, 80), body, { name: 'Tech Projects' });
  } catch (e) {
    Logger.log('Emergency mail failed: ' + (e && e.message || e));
  }
}
/** Normalise a priority cell to '', '1', '2', '3', 'E' (Emergency), or 'P' (Parking Lot). */
function normPriority_(v) {
  var s = str_(v).toUpperCase();
  return (s === '1' || s === '2' || s === '3' || s === 'E' || s === PARKING_LOT_PRIORITY) ? s : '';
}
/**
 * Recover a URL out of an Open/Link cell, or (for Open only) rebuild it from
 * the msgId. `cell` is expected to be the cell's *formula* text when it has
 * one — real "=HYPERLINK(url,"label")" formula text, not the computed label
 * getValues() would return for the same cell (see readTickets_, which is why
 * it now passes getFormulas() output here rather than getValues()) — falling
 * back to the plain cell value for the rare bare-pasted-URL case where
 * there's no formula at all.
 *
 * The msgId fallback only applies to Open: a call-in ticket added straight
 * from the board (pb_addTicket) has no Gmail thread behind it at all — it
 * gets a synthetic 'manual-<uuid>' id (see TSB.msgId there) purely so it has
 * *some* stable identifier, the same shape every other ticket needs.
 * Building a Gmail URL out of that id would point at nothing (or worse, an
 * unrelated search result), so it's treated the same as having no id: no
 * openUrl, no "Open in Gmail" button. The Link cell has no such fallback
 * (callers pass '' for msgId) — there's no way to reconstruct an arbitrary
 * link found in an email from nothing, so a Link cell with no formula and no
 * bare URL in it just has no link, full stop.
 */
function ts_openUrl_(openCell, msgId) {
  var s = str_(openCell);
  var m = /HYPERLINK\("([^"]+)"/i.exec(s);
  if (m) return webUrl_(m[1]);
  if (/^https?:\/\//i.test(s)) return s;
  if (!msgId || msgId.indexOf('manual-') === 0) return '';
  return 'https://mail.google.com/mail/u/0/#all/' + msgId;
}
/**
 * Find a ticket row by its message id.
 */
function tsRowOfMsgId_(sh, msgId) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, TSB.msgId, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (str_(ids[i][0]) === msgId) return 2 + i;
  }
  return 0;
}
/**
 * Set a ticket's priority. Id comes in namespaced as "ts:<msgId>".
 * @param {{id:string, value:string}} req
 */
function pb_setTicketPriority(req) {
  return lock_(function () {
    var sh = tsTab_();
    if (!sh) throw new Error('The Tech Support tab does not exist yet.');
    var msgId = str_(req.id).replace(/^ts:/, '');
    var row = tsRowOfMsgId_(sh, msgId);
    if (!row) throw new Error('That ticket is no longer in the Tech Support tab.');
    var v = normPriority_(req.value);
    var oldTicketPrio = normPriority_(sh.getRange(row, TSB.priority).getValue());
    sh.getRange(row, TSB.priority).setValue(v);
    SpreadsheetApp.flush();
    if (v === 'E' && oldTicketPrio !== 'E') {
      sendEmergencyMail_('ticket', str_(sh.getRange(row, TSB.subject).getValue()),
        str_(sh.getRange(row, TSB.projName).getValue()), str_(sh.getRange(row, TSB.message).getValue()));
    }
    return pb_getBoard();
  });
}
// Email Aliases — which Google login a ticket sender's address belongs to.
// One row per sender address. Anyone signed in can pick the person on a ticket
// (TicketModal "Asked by"); the board then remembers it, so every current and
// future ticket from that address shows in that person's "You asked" column.
// Created on first use, like Done Notices. Delete a row to undo a link.
var ALIAS_TAB = 'Email Aliases';
var ALIAS_HEADERS = ['Sender address', 'Belongs to (Google login)', 'Linked by', 'Linked at'];
var AL = { sender: 1, person: 2, by: 3, at: 4 };
var AL_HEADER_ROW = 4;
/** The plain lower-case address inside "Name <a@b.com>" or "a@b.com"; '' if none. */
function bareEmail_(v) {
  var m = /[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/i.exec(str_(v));
  return m ? m[0].toLowerCase() : '';
}
function aliasFirstRow_(sh) {
  var top = sh.getRange(1, 1, Math.min(10, Math.max(1, sh.getLastRow())), 1).getValues();
  for (var i = 0; i < top.length; i++) {
    if (str_(top[i][0]) === ALIAS_HEADERS[0]) return i + 2;
  }
  return 1;
}
function aliasSheet_() {
  var ss = ss_();
  var sh = ss.getSheetByName(ALIAS_TAB);
  if (!sh || sh.getLastRow() === 0) {
    if (!sh) sh = ss.insertSheet(ALIAS_TAB);
    CacheService.getScriptCache().remove('book_info');
    sh.getRange(1, 1, 3, 1).setValues([
      ['Email Aliases: a ticket sender address that belongs to someone else\'s Google login. The board writes a row when someone picks "Asked by" on a ticket.'],
      ['Tickets from the sender address then show in that person\'s "You asked" column. Delete a row to undo the link.'],
      ['Do not move columns or the header row: the board reads them by position.']
    ]);
    sh.getRange(AL_HEADER_ROW, 1, 1, ALIAS_HEADERS.length).setValues([ALIAS_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(AL_HEADER_ROW);
    sh.setColumnWidth(AL.sender, 220);
    sh.setColumnWidth(AL.person, 220);
    sh.getRange(AL_HEADER_ROW + 1, AL.at, sh.getMaxRows() - AL_HEADER_ROW, 1).setNumberFormat('yyyy-mm-dd hh:mm');
  }
  return sh;
}
/** {senderAddress: personAddress}. Never creates the tab. */
function readAliasMap_() {
  var out = {};
  var sh = ss_().getSheetByName(ALIAS_TAB);
  if (!sh) return out;
  var first = aliasFirstRow_(sh), last = sh.getLastRow();
  if (last < first) return out;
  sh.getRange(first, 1, last - first + 1, 2).getValues().forEach(function (r) {
    var a = str_(r[0]).toLowerCase(), b = str_(r[1]).toLowerCase();
    if (a && b) out[a] = b;
  });
  return out;
}
/** Aliases must never be able to break loading the board: on any error, none. */
function safeAliasMap_() {
  try { return readAliasMap_(); } catch (e) { return {}; }
}
/**
 * Link a ticket's sender address to a person (their Google login email), or
 * remove the link (blank person). Any signed-in person may do this. Applies
 * to every ticket from that sender address, now and later.
 * @param {{id:string, person:string}} req  id is "ts:<msgId>"
 */
function pb_setTicketAsker(req) {
  return lock_(function () {
    if (!userEmail_()) throw new Error('You need to be signed in.');
    var sh = tsTab_();
    if (!sh) throw new Error('The Tech Support tab does not exist yet.');
    var msgId = str_(req && req.id).replace(/^ts:/, '');
    var row = tsRowOfMsgId_(sh, msgId);
    if (!row) throw new Error('That ticket is no longer in the Tech Support tab.');
    var sender = bareEmail_(sh.getRange(row, TSB.email).getValue());
    if (!sender) throw new Error('This ticket has no sender address to link.');
    var person = str_(req && req.person).toLowerCase();
    if (person && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(person)) throw new Error('That is not an email address.');
    var ash = aliasSheet_();
    var first = aliasFirstRow_(ash), last = ash.getLastRow();
    var found = 0;
    if (last >= first) {
      var vals = ash.getRange(first, 1, last - first + 1, 1).getValues();
      for (var i = 0; i < vals.length; i++) {
        if (str_(vals[i][0]).toLowerCase() === sender) { found = first + i; break; }
      }
    }
    if (!person || person === sender) {
      if (found) deleteRequestRow_(ash, found);
    } else if (found) {
      ash.getRange(found, AL.person, 1, 3).setValues([[person, userEmail_(), cellTime_(new Date())]]);
      ash.getRange(found, AL.at).setNumberFormat('yyyy-mm-dd hh:mm');
    } else {
      var nr = Math.max(ash.getLastRow() + 1, first);
      ash.getRange(nr, 1, 1, 4).setValues([[sender, person, userEmail_(), cellTime_(new Date())]]);
      ash.getRange(nr, AL.at).setNumberFormat('yyyy-mm-dd hh:mm');
    }
    if (person) ensureKnownPerson_(person);
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Assign or reassign a ticket's owner. Id comes in namespaced as
 * "ts:<msgId>". Free text, same as a project's owner — but the app only ever
 * suggests names already in use (see splitOwners_ / the owners list built in
 * pb_getBoard), so in practice it stays "Andrej", not "Andrej Suske" or the
 * requester's own name copied over from the email.
 * @param {{id:string, value:string}} req
 */
function pb_setTicketOwner(req) {
  return lock_(function () {
    var sh = tsTab_();
    if (!sh) throw new Error('The Tech Support tab does not exist yet.');
    var msgId = str_(req.id).replace(/^ts:/, '');
    var row = tsRowOfMsgId_(sh, msgId);
    if (!row) throw new Error('That ticket is no longer in the Tech Support tab.');
    sh.getRange(row, TSB.owner).setValue(cellText_(req.value));
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Edit a ticket's Notes cell from the app. Notes started out as a read-only
 * display of whatever mail sync (or a manual call-in) wrote there — this is
 * the first ticket field the app can freely rewrite rather than just
 * assign/pick, so someone can jot a status update without opening the sheet.
 * Id comes in namespaced "ts:<msgId>", same as every other ticket setter.
 * @param {{id:string, value:string}} req
 */
function pb_setTicketNotes(req) {
  return lock_(function () {
    var sh = tsTab_();
    if (!sh) throw new Error('The Tech Support tab does not exist yet.');
    var msgId = str_(req.id).replace(/^ts:/, '');
    var row = tsRowOfMsgId_(sh, msgId);
    if (!row) throw new Error('That ticket is no longer in the Tech Support tab.');
    sh.getRange(row, TSB.notes).setValue(cellText_(req.value));
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Mark (or unmark) a ticket resolved directly from the app, instead of
 * ticking the Done checkbox by hand on the Tech Support tab. A resolved
 * ticket leaves the board entirely — readTickets_() only ever returns rows
 * whose Done box is unticked — so there's no in-app view of a done ticket
 * afterward; undoing this still means unchecking the box in the sheet
 * itself, same as it always has been. Stamps Done At the same way
 * pb_setRequestDone stamps a request's, for a readable record of when.
 * @param {{id:string, done:boolean}} req
 */
// Done Notices — who was told, from the board, that a request was finished.
// One row per person chosen in the "Mark done" box; their bell shows it until
// they dismiss it or open the project (Seen At is filled then). Created on
// first use, like Collab Acks.
var NOTICE_TAB = 'Done Notices';
var NOTICE_HEADERS = ['Notice ID', 'Request ID', 'Project ID', 'Project', 'Request', 'To', 'Message', 'From', 'At', 'Seen At', 'Ticket message'];
var NT = { id: 1, reqId: 2, projId: 3, project: 4, request: 5, to: 6, text: 7, by: 8, at: 9, seen: 10, ticket: 11 };
var NT_HEADER_ROW = 4;
/** First data row of the Done Notices tab: the row after the 'Notice ID' header
 *  (looked for in the top 10 rows), or row 1 if the tab has no header. Reading
 *  it this way means notices are found wherever the tab's data starts. */
function noticeFirstRow_(sh) {
  var top = sh.getRange(1, 1, Math.min(10, Math.max(1, sh.getLastRow())), 1).getValues();
  for (var i = 0; i < top.length; i++) {
    if (str_(top[i][0]) === NOTICE_HEADERS[0]) return i + 2;
  }
  return 1;
}
function noticeSheet_() {
  var ss = ss_();
  var sh = ss.getSheetByName(NOTICE_TAB);
  // A tab that exists but is completely empty gets the notes + header too.
  if (!sh || sh.getLastRow() === 0) {
    if (!sh) sh = ss.insertSheet(NOTICE_TAB);
    CacheService.getScriptCache().remove('book_info');
    sh.getRange(1, 1, 3, 1).setValues([
      ['Done Notices: one row per person told that a request was finished. The board writes a row when someone marks a request done and ticks "Bell" for a person.'],
      ['"To" sees it in their bell until they dismiss it or open the project; "Seen At" is filled in then. Delete a row to take a notice back.'],
      ['Do not move columns or the header row: the board reads them by position.']
    ]);
    sh.getRange(NT_HEADER_ROW, 1, 1, NOTICE_HEADERS.length).setValues([NOTICE_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(NT_HEADER_ROW);
    sh.setColumnWidth(NT.request, 260);
    sh.setColumnWidth(NT.text, 260);
    sh.getRange(NT_HEADER_ROW + 1, NT.at, sh.getMaxRows() - NT_HEADER_ROW, 2).setNumberFormat('yyyy-mm-dd hh:mm');
  }
  return sh;
}
/** Unseen bell notices addressed to me, newest first. Never creates the tab. */
function readMyNoticeNotifications_(me) {
  me = (me || userEmail_() || '').toLowerCase();
  if (!me) return [];
  var sh = ss_().getSheetByName(NOTICE_TAB);
  if (!sh) return [];
  var first = noticeFirstRow_(sh);
  var last = sh.getLastRow();
  if (last < first) return [];
  var vals = sh.getRange(first, 1, last - first + 1, NOTICE_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    if (str_(r[NT.to - 1]).toLowerCase() !== me) continue;
    if (r[NT.seen - 1] instanceof Date) continue;
    var at = r[NT.at - 1];
    out.push({
      id      : 'notice:' + str_(r[NT.id - 1]),
      projId  : str_(r[NT.projId - 1]),
      project : str_(r[NT.project - 1]),
      note    : str_(r[NT.text - 1]) || ('Marked done: ' + str_(r[NT.request - 1])),
      kind    : 'notice',
      at      : at instanceof Date ? at.getTime() : 0,
      byWhom  : str_(r[NT.by - 1]),
      threadId: str_(r[NT.reqId - 1]),
      subject : str_(r[NT.request - 1]),
      ticketMessage: str_(r[NT.ticket - 1])
    });
  }
  return out.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
}
/** Notices must never be able to break loading the board: on any error, show none. */
function safeNotices_(me) {
  try { return readMyNoticeNotifications_(me); } catch (e) { return []; }
}
/** Mark my unseen notices as seen. match(noticeId, projId) picks which ones. */
function ackNotices_(me, match) {
  me = (me || '').toLowerCase();
  if (!me) return;
  var sh = ss_().getSheetByName(NOTICE_TAB);
  if (!sh) return;
  var first = noticeFirstRow_(sh);
  var last = sh.getLastRow();
  if (last < first) return;
  var vals = sh.getRange(first, 1, last - first + 1, NOTICE_HEADERS.length).getValues();
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    if (str_(r[NT.to - 1]).toLowerCase() !== me || r[NT.seen - 1] instanceof Date) continue;
    if (match(str_(r[NT.id - 1]), str_(r[NT.projId - 1]))) {
      sh.getRange(first + i, NT.seen).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
    }
  }
}
function cleanEmails_(list, me) {
  var seen = {}, out = [];
  (list || []).forEach(function (e) {
    e = str_(e).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e === me || seen[e]) return;
    seen[e] = true; out.push(e);
  });
  return out;
}
function pb_setTicketDone(req) {
  return lock_(function () {
    var sh = tsTab_();
    if (!sh) throw new Error('The Tech Support tab does not exist yet.');
    var msgId = str_(req.id).replace(/^ts:/, '');
    var row = tsRowOfMsgId_(sh, msgId);
    if (!row) throw new Error('That ticket is no longer in the Tech Support tab.');
    var done = !!(req && req.done);
    // The same click sent again (reload, dropped connection): bell notices and
    // emails already went out, so do nothing more.
    if (done && req.notify && req.newId) {
      var sentKey = 'done_' + newRowId_(req);
      var sentCache = CacheService.getScriptCache();
      if (sentCache.get(sentKey)) return pb_getBoard();
    }
    sh.getRange(row, TSB.done).setValue(done);
    if (done) {
      sh.getRange(row, TSB.doneAt).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
    } else {
      sh.getRange(row, TSB.doneAt).clearContent();
    }
    if (sentKey) { SpreadsheetApp.flush(); sentCache.put(sentKey, '1', 21600); }
    // Who to tell (chosen in the "Mark done" box on a Tech Support card):
    // a bell notice and/or an email per person, with an optional message.
    // Nothing is sent unless asked.
    var mailFailed = [];
    var nt = done ? req.notify : null;
    if (nt) {
      var by = userEmail_() || 'unknown';
      var subject = str_(sh.getRange(row, TSB.subject).getValue()).replace(/\s+/g, ' ').trim();
      var linkedId = str_(sh.getRange(row, TSB.projId).getValue());
      var ticketBody = str_(sh.getRange(row, TSB.message).getValue()).slice(0, 3000);
      var msg = str_(nt.text);
      var bellTo = cleanEmails_(nt.bell, by.toLowerCase());
      if (bellTo.length) {
        var nsh = noticeSheet_();
        var rows = bellTo.map(function (to) {
          return [uuid_(), msgId, linkedId, cellText_(subject), cellText_(subject), to, cellText_(msg), by, cellTime_(new Date()), '', cellText_(ticketBody)];
        });
        nsh.getRange(nsh.getLastRow() + 1, 1, rows.length, NOTICE_HEADERS.length).setValues(rows);
        nsh.getRange(nsh.getLastRow() - rows.length + 1, NT.at, rows.length, 2).setNumberFormat('yyyy-mm-dd hh:mm');
      }
      // A message written in the "Mark done" box is always kept with the ticket,
      // even when nobody was ticked to be told (row with a blank "to": nobody is
      // notified, the Tickets done window shows it as "What was done").
      if (msg && !bellTo.length) {
        var keep = noticeSheet_();
        keep.getRange(keep.getLastRow() + 1, 1, 1, NOTICE_HEADERS.length)
          .setValues([[uuid_(), msgId, linkedId, cellText_(subject), cellText_(subject), '', cellText_(msg), by, cellTime_(new Date()), '', cellText_(ticketBody)]]);
        keep.getRange(keep.getLastRow(), NT.at, 1, 1).setNumberFormat('yyyy-mm-dd hh:mm');
      }
      cleanEmails_(nt.email, by.toLowerCase()).forEach(function (to) {
        try {
          GmailApp.sendEmail(to, 'Done: ' + subject.slice(0, 80),
            by + ' marked a tech support ticket done.\n\nTicket: ' + subject +
            (msg ? '\n\nMessage:\n' + msg : ''),
            { name: 'Tech Projects' });
        } catch (e) { mailFailed.push(to + ' (' + (e && e.message || e) + ')'); }
      });
    }
    SpreadsheetApp.flush();
    var doneBoard = pb_getBoard();
    if (mailFailed.length) doneBoard.warning = 'The ticket is marked done, but this email could not be sent: ' + mailFailed.join('; ');
    return doneBoard;
  });
}
/**
 * Resolve a project id to {id, name}. A blank id resolves to {id:'', name:''}
 * — "not linked" — rather than throwing, so callers can pass through an
 * empty selection to mean "unlink" without a special case. A non-blank id
 * that no longer exists on the Projects tab does throw, since silently
 * linking to nothing would look like it worked.
 */
function resolveProjectRef_(pid) {
  pid = str_(pid);
  if (!pid) return { id: '', name: '' };
  var psh = sheet_();
  ensureHelperColumns_(psh);
  var prow = rowOfId_(psh, pid);
  if (!prow) throw new Error('That project is no longer in the sheet.');
  return { id: pid, name: str_(psh.getRange(prow, CX.project).getValue()) };
}
/**
 * Link (or unlink) a ticket to a project. Writes both the project's stable
 * id, which the app keys on, and its current name, kept only so the raw
 * sheet stays readable at a glance — if the project is later renamed, the
 * name here goes stale until the link is re-saved, but the id keeps working.
 * @param {{id:string, projectId:string}} req
 */
function pb_setTicketProject(req) {
  return lock_(function () {
    var sh = tsTab_();
    if (!sh) throw new Error('The Tech Support tab does not exist yet.');
    var msgId = str_(req.id).replace(/^ts:/, '');
    var row = tsRowOfMsgId_(sh, msgId);
    if (!row) throw new Error('That ticket is no longer in the Tech Support tab.');
    var ref = resolveProjectRef_(req.projectId);
    sh.getRange(row, TSB.projId).setValue(ref.id);
    sh.getRange(row, TSB.projName).setValue(cellText_(ref.name));
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Add a Tech Support ticket to a project as a request: posts "Ticket from
 * <sender>: <subject> + message" on the project's Requests feed (as the
 * signed-in person), links the ticket to that project, and tells the
 * project's collaborators. The ticket stays on the board. Adding the same
 * ticket to the same project twice is refused.
 * @param {{id:string, projectId:string}} req  id = "ts:<msgId>"; projectId
 *   defaults to the ticket's linked project.
 * @return the full board, refreshed.
 */
function pb_ticketToProject(req) {
  return lock_(function () {
    var tsh = tsTab_();
    if (!tsh) throw new Error('The Tech Support tab does not exist yet.');
    var msgId = str_(req && req.id).replace(/^ts:/, '');
    var trow = tsRowOfMsgId_(tsh, msgId);
    if (!trow) throw new Error('That ticket is no longer in the Tech Support tab.');
    var subject = str_(tsh.getRange(trow, TSB.subject).getValue());
    var message = str_(tsh.getRange(trow, TSB.message).getValue());
    var from    = str_(tsh.getRange(trow, TSB.from).getValue());
    var email   = str_(tsh.getRange(trow, TSB.email).getValue());
    var newId = newRowId_(req);
    if (reqRowOfId_(reqSheet_(), newId)) return pb_getBoard();    // already added
    var projId  = str_(req && req.projectId) || str_(tsh.getRange(trow, TSB.projId).getValue());
    if (!projId) throw new Error('Pick a project for this ticket first.');
    var psh = sheet_();
    ensureHelperColumns_(psh);
    var projRow = rowOfId_(psh, projId);
    if (!projRow) throw new Error('That project is no longer in the sheet.');
    var pname = str_(psh.getRange(projRow, CX.project).getValue());
    var note = ticketRequestNote_(from, email, subject, message);
    if (readTicketRequestSet_()[projId + '|' + note]) {
      throw new Error('This ticket was already added to "' + pname + '".');
    }
    var sh = reqSheet_();
    var me = userEmail_() || 'unknown';
    var row = sh.getLastRow() + 1;
    addRow_(sh, row, function () {
    sh.getRange(row, REQ.projId).setValue(projId);
    sh.getRange(row, REQ.project).setValue(cellText_(pname));
    sh.getRange(row, REQ.user).setValue(me);
    sh.getRange(row, REQ.at).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(row, REQ.note).setValue(cellText_(note));
    sh.getRange(row, REQ.id).setValue(newId);                     // last: this marks the row as complete
    });
    stampProjectEvent_(psh, projRow, me, note);
    // Link the ticket to this project (same two cells pb_setTicketProject writes).
    tsh.getRange(trow, TSB.projId).setValue(projId);
    tsh.getRange(trow, TSB.projName).setValue(cellText_(pname));
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Add a manual "call-in" ticket — a request that came in by phone or in
 * person, not by email. Written to the Tech Support tab like a synced ticket,
 * but with a synthetic id prefixed "manual-" so the Gmail sync never touches
 * it. Received time is now, so it sorts in with the rest.
 * @param {{subject:string, from:string, notes:string, priority:string, owner:string, projectId:string, link:string}} req
 */
function pb_addTicket(req) {
  // Screenshots attached in the New support request dialog: upload to Drive
  // BEFORE taking the lock (slow), then write one history note against the
  // ticket inside the lock. Max 5, images only.
  var imagesIn = ((req && req.images) || []).slice(0, 5).filter(function (im) {
    return im && typeof im.data === 'string' && im.data.length &&
           String(im.mimeType || 'image/jpeg').indexOf('image/') === 0;
  });
  var id = 'manual-' + newRowId_(req);
  var had = tsTab_();
  if (had && tsRowOfMsgId_(had, id)) return pb_getBoard();        // already added
  var uploaded = imagesIn.map(uploadRequestImage_);
  return lock_(function () {
    var sh = tsTab_();
    // Again under the lock: the first try may have been saved while this one waited.
    if (sh && tsRowOfMsgId_(sh, id)) return pb_getBoard();
    if (!sh) {
      // The Tech Support tab is normally created by Mail.gs. If mail sync
      // hasn't run yet, make a minimal tab so call-ins still work.
      var ss = ss_();
      sh = ss.insertSheet(TS_TAB_NAME);
      var headers = ['Received', 'From', 'Email', 'Subject', 'Message', 'Link',
                     'Open', 'Notes', 'Minutes', 'Done', 'Done at', '_msgId', 'Priority', 'Owner',
                     'Project', '_projId'];
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
    var subject = str_(req && req.subject);
    if (!subject) throw new Error('The request needs a short description.');
    var link = webUrl_(req.link);
    if (str_(req.link) && !link) throw new Error('The link is not a web address.');
    var row = sh.getLastRow() + 1;
    var pref = resolveProjectRef_(req.projectId);                 // may refuse: before anything is written
    addRow_(sh, row, function () {
    sh.getRange(row, TSB.received).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
    sh.getRange(row, TSB.from).setValue(cellText_(req.from));
    // Who submitted it in the app, so the board can show this ticket to them.
    sh.getRange(row, TSB.email).setValue(userEmail_() || '');
    sh.getRange(row, TSB.subject).setValue(cellText_(subject));
    sh.getRange(row, TSB.message).setValue(cellText_(req.message));
    if (link) {
      var u = link;
      sh.getRange(row, TSB.link).setValue('=HYPERLINK("' + u.replace(/"/g, '%22') + '","link")');
    }
    sh.getRange(row, TSB.notes).setValue(cellText_(req.notes));
    sh.getRange(row, TSB.done).insertCheckboxes().setValue(false);
    sh.getRange(row, TSB.priority).setValue(normPriority_(req.priority));
    sh.getRange(row, TSB.owner).setValue(cellText_(req.owner));
    sh.getRange(row, TSB.projId).setValue(pref.id);
    sh.getRange(row, TSB.projName).setValue(cellText_(pref.name));
    if (uploaded.length) {
      var rsh = reqSheet_();
      var rrow = rsh.getLastRow() + 1;
      addRow_(rsh, rrow, function () {
      rsh.getRange(rrow, REQ.id).setValue(uuid_());
      rsh.getRange(rrow, REQ.projId).setValue('ts:' + id);
      rsh.getRange(rrow, REQ.project).setValue(cellText_(subject));
      rsh.getRange(rrow, REQ.user).setValue(userEmail_() || 'unknown');
      rsh.getRange(rrow, REQ.at).setValue(cellTime_(new Date())).setNumberFormat('yyyy-mm-dd hh:mm');
      rsh.getRange(rrow, REQ.note).setValue('');
      rsh.getRange(rrow, REQ.images).setValue(JSON.stringify(uploaded));
      // A plain history entry, not a request, so it never shows as a card in the Requests panel.
      rsh.getRange(rrow, REQ.type).setValue('note');
      });
    }
    sh.getRange(row, TSB.msgId).setValue(id);                     // last: this marks the row as complete
    });
    SpreadsheetApp.flush();
    if (normPriority_(req.priority) === 'E') {
      sendEmergencyMail_('ticket', subject, pref.name, str_(req.message));
    }
    return pb_getBoard();
  });
}
/**
 * Resolve an id to its current row. Rows move, so never trust a cached row.
 */
function rowOfId_(sh, id) {
  var lastRow = sh.getLastRow();
  if (lastRow <= HEADER_ROW) return 0;
  var ids = sh.getRange(HEADER_ROW + 1, CX.id, lastRow - HEADER_ROW, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (str_(ids[i][0]) === id) return HEADER_ROW + 1 + i;
  }
  return 0;
}
/* ------------------------------------------------------------------ writers */
/**
 * Write one field on one project. Returns the fresh board.
 * @param {{id:string, field:string, value:string}} req
 */
function setFieldRaw_(sh, req) {
    {
    var col = EDITABLE[req.field];
    if (!col) throw new Error('Field "' + req.field + '" is not editable from the board.');
    var row = rowOfId_(sh, req.id);
    if (!row) throw new Error('That project is no longer in the sheet — it may have been deleted.');
    if (req.field === 'project' && str_(req.value) === '') {
      throw new Error('A project needs a name.');
    }
    // Read before writing, only so a collaborator event can compare — see
    // below. Every other field write is unaffected by this.
    var oldValue = str_(sh.getRange(row, col).getValue());
    if (req.field === 'status' && str_(req.value) === TS_LANE) throw new Error('"Tech Support" is only for support tickets.');
    sh.getRange(row, col).setValue(req.field === 'priority' ? str_(req.value) : cellText_(req.value));
    // Setting priority to Parking Lot always moves the card into the Wait
    // lane (relabelled "Parking Lot" in the UI, but "Wait" is still what's
    // stored in the Status column — see the note by PARKING_LOT_PRIORITY).
    // Enforced here, not just in the UI, so it holds no matter what wrote
    // the priority field.
    if (req.field === 'priority' && str_(req.value).toUpperCase() === PARKING_LOT_PRIORITY) {
      sh.getRange(row, CX.status).setValue(PARKING_LOT_LANE);
    }
    // Collaborator notification — only for the two fields agreed as
    // "meaningful milestones" (see readMyCollabNotifications_ for the full
    // rule): status and priority, not every field. Only fires when the
    // value actually changed, so re-saving an unchanged field isn't logged
    // as an event — the frontend already only sends genuinely changed
    // fields, but this holds regardless of caller.
    if ((req.field === 'status' || req.field === 'priority') && oldValue !== str_(req.value)) {
      var desc = req.field === 'status'
        ? 'Status changed to ' + laneLabel_(req.value)
        : 'Priority changed to ' + priorityLabel_(req.value);
      stampProjectEvent_(sh, row, userEmail_() || 'unknown', desc);
    }
    if (req.field === 'priority' && str_(req.value).toUpperCase() === 'E' && oldValue.toUpperCase() !== 'E') {
      sendEmergencyMail_('project', str_(sh.getRange(row, CX.project).getValue()), '', str_(sh.getRange(row, CX.notes).getValue()));
    }
    }
}
function pb_setField(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    setFieldRaw_(sh, req);
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Change (or clear) the link on one project — the button labelled by the Link
 * column. Writes a normal clickable =HYPERLINK(url, label) into that cell,
 * which replaces whatever was there before (including a smart chip). Anyone
 * who can open the board may do this. Only http(s) addresses are accepted. An
 * empty address clears the cell. An empty label falls back to "link".
 * @param {{id:string, url:string, label:string}} req
 * @return the full board, refreshed.
 */
function setLinkRaw_(sh, req) {
  var row = rowOfId_(sh, str_(req && req.id));
  if (!row) throw new Error('That project is no longer in the sheet — it may have been deleted.');
  var url = str_(req && req.url);
  var label = str_(req && req.label) || 'link';
  if (!url) {
    sh.getRange(row, CX.link).clearContent();
  } else {
    if (!/^https?:\/\/\S+$/i.test(url)) {
      throw new Error('The link must start with http:// or https:// and have no spaces.');
    }
    sh.getRange(row, CX.link).setValue(
      '=HYPERLINK("' + url.replace(/"/g, '%22') + '","' + label.replace(/"/g, '""') + '")');
  }
}
/**
 * The extra links of a project card, stored as JSON text in the hidden
 * _moreLinks column. Anything unreadable gives an empty list, never an error,
 * so a hand-edited cell can't break the board.
 */
function parseMoreLinks_(cell) {
  var t = str_(cell);
  if (!t) return [];
  try {
    var a = JSON.parse(t);
    if (!Array.isArray(a)) return [];
    return a.filter(function (x) { return x && /^https?:\/\/\S+$/i.test(str_(x.url)); })
            .slice(0, 10)
            .map(function (x) { return { url: str_(x.url), label: str_(x.label).slice(0, 40) }; });
  } catch (e) { return []; }
}
/**
 * Replace the extra links of one project (links 2, 3, ...; link 1 stays the
 * Link column). Max 10, each http(s) without spaces.
 * @param {{id:string, links:{url:string,label:string}[]}} req
 * @return the full board, refreshed.
 */
function pb_setMoreLinks(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var row = rowOfId_(sh, str_(req && req.id));
    if (!row) throw new Error('That project is no longer in the sheet — it may have been deleted.');
    var links = (req && req.links) || [];
    if (!Array.isArray(links) || links.length > 10) throw new Error('At most 10 extra links.');
    var clean = links.map(function (x) {
      var url = str_(x && x.url);
      if (!/^https?:\/\/\S+$/i.test(url)) {
        throw new Error('The link must start with http:// or https:// and have no spaces.');
      }
      return { url: url, label: str_(x && x.label).slice(0, 40) };
    });
    var cell = sh.getRange(row, CX.moreLinks);
    if (clean.length) cell.setValue(JSON.stringify(clean)); else cell.clearContent();
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
function pb_setLink(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    setLinkRaw_(sh, req);
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Save several fields of one project in ONE call (one lock, one board read) —
 * used by the project window's Save so it does not pay for a full board read
 * per field. fields = { project:"…", priority:"…", … } using the same names as
 * pb_setField; link = {url, label} is optional and written last.
 * @param {{id:string, fields:Object, link:{url:string,label:string}}} req
 * @return the full board, refreshed.
 */
function pb_setFields(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var id = str_(req && req.id);
    var fields = (req && req.fields) || {};
    Object.keys(fields).forEach(function (f) {
      setFieldRaw_(sh, { id: id, field: f, value: fields[f] });
    });
    if (req && req.link) setLinkRaw_(sh, { id: id, url: req.link.url, label: req.link.label });
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Move a card: set its status, and renumber _sort for the whole target lane
 * so the drop position sticks. The Parking Lot pairing works both ways —
 * pb_setField()/pb_addProject() move a card here when its priority becomes
 * Parking Lot; dragging a card here does the reverse, setting its priority
 * to Parking Lot. Dragging a card *out* doesn't clear the priority back —
 * only entering the lane is a strong enough signal to touch priority for,
 * leaving is ambiguous (could just be reordering on the way somewhere else).
 * @param {{id:string, status:string, orderedIds:string[]}} req
 */
function pb_moveCard(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var row = rowOfId_(sh, req.id);
    if (!row) throw new Error('That project is no longer in the sheet — it may have been deleted.');
    if (str_(req.status) === TS_LANE) throw new Error('"Tech Support" is only for support tickets.');
    var oldStatus = str_(sh.getRange(row, CX.status).getValue());
    sh.getRange(row, CX.status).setValue(req.status);
    if (str_(req.status) === PARKING_LOT_LANE) {
      sh.getRange(row, CX.priority).setValue(PARKING_LOT_PRIORITY);
    }
    // Same collaborator-notification rule as pb_setField's status branch —
    // only log an event if the lane actually changed, so a same-lane
    // reorder drag (if one ever routes through here) doesn't count as one.
    if (oldStatus !== str_(req.status)) {
      stampProjectEvent_(sh, row, userEmail_() || 'unknown', 'Status changed to ' + laneLabel_(req.status));
    }
    // Renumber the destination lane in 10s so later inserts have room.
    var lastRow = sh.getLastRow();
    var ids     = sh.getRange(HEADER_ROW + 1, CX.id, lastRow - HEADER_ROW, 1).getValues();
    var rowOf   = {};
    for (var i = 0; i < ids.length; i++) {
      var v = str_(ids[i][0]);
      if (v) rowOf[v] = HEADER_ROW + 1 + i;
    }
    (req.orderedIds || []).forEach(function (cid, idx) {
      var r = rowOf[cid];
      if (r) sh.getRange(r, CX.sort).setValue((idx + 1) * 10);
    });
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Reorder within a lane without changing status.
 * @param {{orderedIds:string[]}} req
 */
function pb_reorder(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var lastRow = sh.getLastRow();
    if (lastRow <= HEADER_ROW) return pb_getBoard();
    var ids   = sh.getRange(HEADER_ROW + 1, CX.id, lastRow - HEADER_ROW, 1).getValues();
    var rowOf = {};
    for (var i = 0; i < ids.length; i++) {
      var v = str_(ids[i][0]);
      if (v) rowOf[v] = HEADER_ROW + 1 + i;
    }
    (req.orderedIds || []).forEach(function (cid, idx) {
      var r = rowOf[cid];
      if (r) sh.getRange(r, CX.sort).setValue((idx + 1) * 10);
    });
    SpreadsheetApp.flush();
    return pb_getBoard();
  });
}
/**
 * Append a new project row at the bottom of the sheet.
 * @param {{project:string, status:string, owner:string, priority:string}} req
 */
function pb_addProject(req) {
  return lock_(function () {
    var sh = sheet_();
    ensureHelperColumns_(sh);
    var name = str_(req.project);
    if (!name) throw new Error('A project needs a name.');
    var newId = newRowId_(req);
    if (rowOfId_(sh, newId)) return pb_getBoard();                // already added
    var row = sh.getLastRow() + 1;
    var prio = '';
    addRow_(sh, row, function () {
    sh.getRange(row, CX.project).setValue(cellText_(name));
    sh.getRange(row, CX.entity).setValue(cellText_(req.entity));
    // Same rule as pb_setField: a project created straight into Parking Lot
    // priority lands in the Wait lane, whatever status was passed in.
    prio = str_(req.priority);
    var status = prio.toUpperCase() === PARKING_LOT_PRIORITY ? PARKING_LOT_LANE : str_(req.status);
    sh.getRange(row, CX.status).setValue(status);
    sh.getRange(row, CX.owner).setValue(cellText_(req.owner));
    sh.getRange(row, CX.priority).setValue(prio);
    sh.getRange(row, CX.notes).setValue(cellText_(req.notes));
    if (str_(req.collaborators)) sh.getRange(row, CX.collaborators).setValue(cellText_(req.collaborators));
    if (str_(req.link)) {
      var u = webUrl_(req.link);
      // A web address becomes a clickable link; anything else is kept as text.
      if (u) {
        sh.getRange(row, CX.link).setValue('=HYPERLINK("' + u.replace(/"/g, '%22') + '","link")');
      } else {
        sh.getRange(row, CX.link).setValue(cellText_(req.link));
      }
    }
    sh.getRange(row, CX.id).setValue(newId);
    });
    SpreadsheetApp.flush();
    if (prio.toUpperCase() === 'E') {
      sendEmergencyMail_('project', name, '', str_(req.notes));
    }
    return pb_getBoard();
  });
}
/* ------------------------------------------------------------ feedback popup
 * Anonymous monthly feedback popup (see the playbook). Everything that can
 * change — questions, texts, timing, limits, mail address — lives in this one
 * object. The only sheet object is the FEEDBACK tab, created on first use.
 * Nothing identifying is stored or mailed: no name, email, IP, device or exact
 * time. These two functions deliberately never call userEmail_().
 */
var FEEDBACK_CONFIG = {
  tab: 'FEEDBACK',
  app: 'Tech Projects',
  version: '101',            // update when the board version changes
  language: 'en',
  mailTo: 'cttechsupportdev@gmail.com',
  maxChars: 500,             // longest free text kept
  maxPerRound: 60,           // abuse guard: popup answers accepted per month (this app only)
  maxTaps: 300,              // the same for "Give feedback"
  photoFolder: '1f17hipCzoXABH-nZGObDUgttr0SkQlqu',   // Drive folder "App feedback photos", one for all apps
  maxPhotos: 3, maxPhotoChars: 1100000,
  minDays: 3,                // days of use before the first popup
  cooldownDays: 30,          // after an answer, no popup for this long
  snoozeDays: 7,             // after "Not now", ask again after this long
  maxDismissals: 2,          // this many "Not now" skips the rest of the month
  delayMs: 7000,             // wait after a window closes before showing it
  privacy: '',
  scale: ['Strongly disagree', 'Disagree', 'Neutral', 'Agree', 'Strongly agree'],
  segment: { id: 'frequency', text: 'How often do you use the board?',
             options: [{ id: 'daily', text: 'Daily' }, { id: 'weekly', text: 'A few times a week' }, { id: 'sometimes', text: 'Sometimes' }] },
  q1: { id: 'ease', text: 'The board is easy to use.' },
  q2: { id: 'handling', text: 'My requests and tickets are handled in the time I expect.' },
  q3: { id: 'open', text: 'Is there anything that annoys you, or any suggestion to improve the board? (optional)',
        hint: 'Please do not write names.' }
};
var FEEDBACK_HEADERS = ['Date', 'App', 'Version', 'Language', 'Round', 'Segment',
  'Q1 ID', 'Q1 score', 'Q1 note', 'Q2 ID', 'Q2 score', 'Q2 note', 'Q3 text',
  'Theme', 'Status', 'Reply shown in app', 'Linked change'];
/** What the popup needs: questions, texts and timing. No mail address. */
function pb_getFeedbackConfig() {
  var c = FEEDBACK_CONFIG;
  return {
    language: c.language, maxChars: c.maxChars, minDays: c.minDays, cooldownDays: c.cooldownDays,
    snoozeDays: c.snoozeDays, maxDismissals: c.maxDismissals, delayMs: c.delayMs,
    privacy: c.privacy, scale: c.scale, segment: c.segment, q1: c.q1, q2: c.q2, q3: c.q3
  };
}
/* ------------------------------------------------ feedback dashboard (read only) */
/**
 * Summary of the FEEDBACK tab for the board's feedback dashboard and the chip on
 * project cards. Read only, open to everyone who can open the board, cached 60 s.
 * Which card an app's answers belong to comes from the "Feedback Apps" tab
 * (App as in FEEDBACK column B | Project card as in the projects tab).
 * @return {{allowed:boolean, apps:Array, unmapped:Array}}
 */
function pb_getFeedbackSummary() {
  var cache = CacheService.getScriptCache();
  try { var hit = cache.get('fbsum_v2'); if (hit) return JSON.parse(hit); } catch (e) {}
  var out = fbBuildSummary_();
  try { var js = JSON.stringify(out); if (js.length < 90000) cache.put('fbsum_v2', js, 60); } catch (e) {}
  return out;
}
/** Drive file ids from a Photos cell (links, one per line). */
/**
 * "Give feedback": the person tapped something, chose Problem / Idea / Confusing
 * and wrote a line; the page adds a screenshot. One row in the FEEDBACK tab
 * (scores stay empty) and one mail. The words are never lost because of a picture.
 */
function pb_sendFeedback(p) {
  var c = FEEDBACK_CONFIG;
  p = p || {};
  function plain(t, n) {
    return String(t === null || t === undefined ? '' : t).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]+/g, ' ').trim().slice(0, n);
  }
  var kind = plain(p.kind, 20), text = plain(p.text, c.maxChars), where = plain(p.where, 200).replace(/\n/g, ' ');
  if (['Problem', 'Idea', 'Confusing'].indexOf(kind) < 0) throw new Error('Choose Problem, Idea or Confusing.');
  if (text.length < 3) throw new Error('Please write a few words.');
  var by = userEmail_() || 'unknown';
  var note = '[' + kind + '] ' + text + (where ? '\nWhere: ' + where : '');
  var cache = CacheService.getScriptCache();
  var key = 'tap_' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, by + note, Utilities.Charset.UTF_8));
  if (cache.get(key)) return { ok: true };                       // a second tap or a retry
  var tz = 'America/Los_Angeles', now = new Date();
  var day = Utilities.formatDate(now, tz, 'yyyy-MM-dd'), round = day.slice(0, 7);
  var sh = ss_().getSheetByName(c.tab);
  if (!sh) throw new Error('The FEEDBACK tab is missing.');
  // Pictures first, outside the lock: saving them is slow.
  var links = [], lost = 0;
  (Array.isArray(p.photos) ? p.photos : []).slice(0, c.maxPhotos).forEach(function (b64, i) {
    try {
      if (String(b64).length > c.maxPhotoChars) throw new Error('too big');
      var b = Utilities.base64Decode(String(b64));
      if ((b[0] & 255) !== 255 || (b[1] & 255) !== 216) throw new Error('not a JPEG');
      links.push(DriveApp.getFolderById(c.photoFolder).createFile(Utilities.newBlob(b, 'image/jpeg',
        'TechProjects_' + day + '_' + Utilities.getUuid().slice(0, 8) + '_' + (i + 1) + '.jpg')).getUrl());
    } catch (e) { console.warn('Feedback picture not saved: ' + (e && e.message || e)); lost++; }
  });
  if (lost) note += '\n(' + lost + ' picture' + (lost === 1 ? '' : 's') + ' could not be saved)';
  var state = lock_(function () {
    if (cache.get(key)) return 'again';
    var last = Math.max(sh.getLastRow(), 4), n = 0;
    if (last > 4) sh.getRange(5, 2, last - 4, 4).getDisplayValues().forEach(function (r) { if (str_(r[0]) === c.app && str_(r[3]) === round) n++; });
    if (n >= c.maxTaps) return 'full';
    if (last + 1 > sh.getMaxRows()) sh.insertRowAfter(last);
    sh.getRange(last + 1, 1, 1, 19).setValues([[day, c.app, "'" + c.version, c.language, "'" + round, '', c.q1.id, '', '', c.q2.id, '', '',
      cellText_(note), '', 'New', '', '', links.join('\n'), by]]);
    SpreadsheetApp.flush();
    cache.put(key, '1', 120);
    cache.remove('fbsum_v2');                                    // shows on the board at once
    return 'saved';
  });
  if (state === 'full') return { ok: false, full: true };
  if (state === 'again') return { ok: true };
  try {
    GmailApp.sendEmail(c.mailTo, '[' + c.app + '] Feedback: [' + kind + '] ' + text.replace(/\s+/g, ' ').slice(0, 60),
      'Sent by: ' + by + '\nApp: ' + c.app + ' ' + c.version + '\nDate (Pacific): ' + day + '\n\n' + note +
      (links.length ? '\n\nPictures:\n' + links.join('\n') : '') +
      '\n\nFEEDBACK tab: https://docs.google.com/spreadsheets/d/' + SHEET_ID + '/edit#gid=' + sh.getSheetId(), { name: 'Tech Projects' });
  } catch (e) { console.warn('Feedback mail failed: ' + (e && e.message || e)); }
  return { ok: true, lost: lost };
}
function fbPhotoIds_(cell) {
  var ids = [];
  String(cell || '').split(/[\s,]+/).forEach(function (t) {
    var m = /\/d\/([A-Za-z0-9_-]{10,})/.exec(t) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(t);
    if (m && ids.indexOf(m[1]) < 0) ids.push(m[1]);
  });
  return ids;
}
function fbBuildSummary_() {
  var ss = ss_();
  var sh = ss.getSheetByName(FEEDBACK_CONFIG.tab);
  var empty = { allowed: true, apps: [], unmapped: [] };
  // Mapping: app -> project card (rows 5+ of "Feedback Apps").
  var map = {}, order = [];
  var msh = ss.getSheetByName('Feedback Apps');
  if (msh && msh.getLastRow() >= 5) {
    msh.getRange(5, 1, msh.getLastRow() - 4, 2).getDisplayValues().forEach(function (r) {
      var a = str_(r[0]), p = str_(r[1]);
      if (a && !map.hasOwnProperty(a)) { map[a] = p; order.push(a); }
    });
  }
  var groups = {};
  order.forEach(function (a) { groups[a] = []; });
  var seenApps = order.slice();
  if (sh && sh.getLastRow() >= 5) {
    var vals = sh.getRange(5, 1, sh.getLastRow() - 4, 18).getDisplayValues();
    for (var i = 0; i < vals.length; i++) {
      var r = vals[i];
      var app = str_(r[1]);
      if (!app) continue;
      var q1 = Number(r[7]), q2 = Number(r[10]);
      var it = {
        row: i + 5, date: str_(r[0]), round: str_(r[4]), version: str_(r[2]), lang: str_(r[3]),
        q1: (q1 >= 1 && q1 <= 5) ? q1 : 0, q1n: str_(r[8]),
        q2id: str_(r[9]), q2: (q2 >= 1 && q2 <= 5) ? q2 : 0, q2n: str_(r[11]),
        text: str_(r[12]), theme: str_(r[13]), photos: fbPhotoIds_(r[17])
      };
      if (!it.q1 && !it.q2 && !it.text && !it.q1n && !it.q2n && !it.photos.length) continue;
      if (!groups.hasOwnProperty(app)) { groups[app] = []; seenApps.push(app); }
      groups[app].push(it);
    }
  }
  var tz = Session.getScriptTimeZone();
  var cut = Utilities.formatDate(new Date(Date.now() - 30 * 86400000), tz, 'yyyy-MM-dd');
  function build(app) {
    var rows = groups[app];
    var n = rows.length, sum = 0, cnt = 0, ph = 0, l30 = 0, last = '', dist = [0, 0, 0, 0, 0], by = {};
    rows.forEach(function (it) {
      if (it.q1) { sum += it.q1; cnt++; dist[it.q1 - 1]++; }
      if (/^\d{4}-\d{2}-\d{2}$/.test(it.date)) { if (it.date >= cut) l30++; if (it.date > last) last = it.date; }
      if (it.photos.length) ph++;
      if (it.round) { var m = by[it.round] || (by[it.round] = { round: it.round, s: 0, c: 0, n: 0 }); m.n++; if (it.q1) { m.s += it.q1; m.c++; } }
    });
    var months = Object.keys(by).sort().slice(-6).map(function (k) {
      return { round: k, avg: by[k].c ? Math.round(10 * by[k].s / by[k].c) / 10 : 0, n: by[k].n };
    });
    var items = rows.slice().sort(function (a, b) { return (a.date < b.date ? 1 : a.date > b.date ? -1 : b.row - a.row); })
      .slice(0, 50).map(function (it) { var o = {}; for (var k in it) if (k !== 'round') o[k] = it[k]; return o; });
    return { app: app, project: map.hasOwnProperty(app) ? map[app] : '', n: n,
             avgQ1: cnt ? Math.round(10 * sum / cnt) / 10 : 0, withPhotos: ph, dist: dist, last30: l30, lastDate: last,
             months: months, items: items };
  }
  var apps = [], unmapped = [];
  seenApps.forEach(function (a) {
    var b = build(a);
    if (map.hasOwnProperty(a)) apps.push(b); else unmapped.push(b);
  });
  var res = empty; res.apps = apps; res.unmapped = unmapped;
  return res;
}
/**
 * One feedback photo as a data URL, for when Drive thumbnails do not load inside
 * the page. Only files that are linked in the FEEDBACK tab.
 */
function pb_getFeedbackPhoto(fileId) {
  fileId = str_(fileId);
  if (!/^[A-Za-z0-9_-]{10,}$/.test(fileId)) throw new Error('Not a photo.');
  var sh = ss_().getSheetByName(FEEDBACK_CONFIG.tab);
  if (!sh || sh.getLastRow() < 5) throw new Error('Not a photo.');
  var ok = false;
  sh.getRange(5, 18, sh.getLastRow() - 4, 1).getDisplayValues().forEach(function (r) {
    if (fbPhotoIds_(r[0]).indexOf(fileId) >= 0) ok = true;
  });
  if (!ok) throw new Error('Not a photo.');
  var blob = DriveApp.getFileById(fileId).getBlob();
  var bytes = blob.getBytes();
  if (bytes.length > 3000000) return '';
  return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(bytes);
}
/**
 * Save one anonymous answer and mail it to the tech support address.
 * @param {{segment:string, q1:{score:number,note:string}, q2:{score:number,note:string}, q3:string}} p
 * @return {{ok:boolean}}
 */
function pb_submitFeedback(p) {
  var c = FEEDBACK_CONFIG;
  function clean(t) {
    var s = String(t === null || t === undefined ? '' : t)
      .replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, c.maxChars);
    if (/^[=+\-@]/.test(s)) s = "'" + s;
    return s;
  }
  function score(v) {
    var n = Number(v);
    return (n === 1 || n === 2 || n === 3 || n === 4 || n === 5) ? n : '';
  }
  p = p || {};
  var q1s = score(p.q1 && p.q1.score), q2s = score(p.q2 && p.q2.score);
  var q1n = clean(p.q1 && p.q1.note), q2n = clean(p.q2 && p.q2.note), q3 = clean(p.q3);
  var seg = '';
  c.segment.options.forEach(function (o) { if (o.id === str_(p.segment)) seg = o.id; });
  if (q1s === '' && q2s === '' && !q1n && !q2n && !q3) throw new Error('Nothing to send.');
  // Same answer sent twice within a minute (double click): save it once.
  var cache = CacheService.getScriptCache();
  var key = 'fb_' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5,
    JSON.stringify([seg, q1s, q1n, q2s, q2n, q3])));
  if (cache.get(key)) return { ok: true };
  var tz = 'America/Los_Angeles';
  var now = new Date();
  var round = Utilities.formatDate(now, tz, 'yyyy-MM');
  var saved = lock_(function () {
    if (cache.get(key)) return null;                 // the same click, saved while this one waited
    var ss = ss_();
    var sh = ss.getSheetByName(c.tab);
    if (!sh) {
      sh = ss.insertSheet(c.tab);
      sh.getRange(1, 1).setValue('FEEDBACK: answers from the monthly feedback popup in the Tech Projects board. Written by the app only, do not edit the answer columns by hand.');
      sh.getRange(2, 1).setValue('The sender is recorded in column S. Do not share this tab outside the team.');
      sh.getRange(3, 1).setValue('You fill Theme, Status, Reply shown in app and Linked change. Scores: 1 = Strongly disagree, 5 = Strongly agree. Every answer is also emailed to ' + c.mailTo + '.');
      sh.getRange(4, 1, 1, FEEDBACK_HEADERS.length).setValues([FEEDBACK_HEADERS])
        .setFontWeight('bold').setFontColor('#000000').setBackground(null);
      sh.setFrozenRows(4);
    }
    var last = sh.getLastRow();
    if (last >= 5) {
      var rounds = sh.getRange(5, 2, last - 4, 4).getDisplayValues();   // all apps share this tab: count ours only
      var n = 0;
      for (var i = 0; i < rounds.length; i++) if (str_(rounds[i][0]) === c.app && str_(rounds[i][3]) === round) n++;
      if (n >= c.maxPerRound) return null;
    }
    var row = Math.max(last, 4) + 1;
    sh.getRange(row, 5).setNumberFormat('@').setValue(round);
    sh.getRange(row, 1).setNumberFormat('yyyy-mm-dd').setValue(Utilities.formatDate(now, tz, 'yyyy-MM-dd'));
    sh.getRange(row, 2, 1, 3).setValues([[c.app, c.version, c.language]]);
    sh.getRange(row, 6, 1, 8).setValues([[seg, c.q1.id, q1s, q1n, c.q2.id, q2s, q2n, q3]]);
    sh.getRange(row, 15).setValue('New'); sh.getRange(row, 19).setValue(CURRENT_USER_);
    SpreadsheetApp.flush();
    cache.put(key, '1', 60);
    return sh.getSheetId();
  });
  if (saved === null) return { ok: true };   // over the monthly cap: ignore quietly
  // Mail: same data as the row, nothing identifying. A mail problem is only logged.
  try {
    var low = (q1s !== '' && q1s <= 2) || (q2s !== '' && q2s <= 2);
    var subject = '[' + c.app + '] Feedback' + (low ? ' LOW SCORE' : '') + ': ' + (q1s === '' ? 'no score' : q1s + '/5');
    var body = 'Sent by: ' + (CURRENT_USER_ || 'unknown') + '\n' + c.app + ' feedback, round ' + round + ', version ' + c.version + ', language ' + c.language + '\n' +
      (seg ? 'How often: ' + seg + '\n' : '') + '\n' +
      c.q1.text + ' ' + (q1s === '' ? '(no answer)' : q1s + '/5 ' + c.scale[q1s - 1]) + (q1n ? '\nNote: ' + q1n : '') + '\n\n' +
      c.q2.text + ' ' + (q2s === '' ? '(no answer)' : q2s + '/5 ' + c.scale[q2s - 1]) + (q2n ? '\nNote: ' + q2n : '') + '\n\n' +
      'Open question: ' + (q3 || '(no answer)') + '\n\n' +
      'FEEDBACK tab: https://docs.google.com/spreadsheets/d/' + SHEET_ID + '/edit#gid=' + saved;
    GmailApp.sendEmail(c.mailTo, subject, body, { name: 'Tech Projects' });
  } catch (e) {
    Logger.log('Feedback mail failed: ' + (e && e.message || e));
  }
  return { ok: true };
}

/* ======================================================================
 * GITHUB PAGES API (Version 86)
 * The board's front end now lives on GitHub Pages and talks to this script
 * with doPost: 'login' (Google sign-in) and 'rpc' (call one board function).
 * The web app runs as the owner account, so board users no longer need
 * access to the sheet. WHO may sign in = tab "APP ACCESS", column
 * "Tech Projects" (central list for all apps). Only functions named in
 * apiFunctions_ can be called from outside.
 * ====================================================================== */
var API_CLIENT_ID = '796335216653-im30hq9jmqe028l7fsjapeqnu5ptrqt6.apps.googleusercontent.com';
var PAGES_URL     = 'https://cascadetropicals.github.io/tech-projects/';
var SESSION_DAYS  = 30;
var MAX_BODY_CHARS = 8000000;
var ACCESS = { wb: '1AXuyYBAw2yviN_e6IwaQrdhB5KOu4ubrdN9ti7MW9HU', tab: 'APP ACCESS', header: 7, app: 'Tech Projects', log: 'APP ACCESS log' };
// The signed-in person for the call being served (set by the rpc router).
var CURRENT_USER_ = '';

var apiFunctions_ = {
  pb_addMilestone: 1, pb_updateMilestone: 1, pb_removeMilestone: 1, pb_getBoard: 1, pb_getDoneTickets: 1,
  pb_getProgress: 1, pb_getRequests: 1, pb_removePerson: 1, pb_addPerson: 1, pb_addRequest: 1,
  pb_setRequestDone: 1, pb_setRequestPriority: 1, pb_editRequest: 1, pb_deleteRequest: 1, pb_ackRequest: 1,
  pb_ackProject: 1, pb_ackAllRequests: 1, pb_startTimer: 1, pb_startAdhoc: 1, pb_stopTimer: 1,
  pb_cancelTimer: 1, pb_archiveProject: 1, pb_restoreProject: 1, pb_toggleTalk: 1, pb_setRate: 1,
  pb_setTicketPriority: 1, pb_setTicketAsker: 1, pb_setTicketOwner: 1, pb_setTicketNotes: 1, pb_setTicketDone: 1,
  pb_setTicketProject: 1, pb_ticketToProject: 1, pb_addTicket: 1, pb_setField: 1, pb_setLink: 1, pb_setMoreLinks: 1,
  pb_setFields: 1, pb_moveCard: 1, pb_reorder: 1, pb_addProject: 1, pb_getFeedbackConfig: 1,
  pb_getFeedbackSummary: 1, pb_getFeedbackPhoto: 1, pb_submitFeedback: 1, pb_sendFeedback: 1
};

function jsonOut_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var out;
  try {
    var raw = (e && e.postData && e.postData.contents) || '';
    if (raw.length > MAX_BODY_CHARS) { out = { ok: false, error: 'Request too large.' }; }
    else {
      var req = JSON.parse(raw || '{}');
      if (req.action === 'login') out = apiLogin_(req);
      else if (req.action === 'rpc') out = apiRpc_(req);
      else out = { ok: false, error: 'Unknown action.' };
    }
  } catch (err) {
    out = { ok: false, error: 'Bad request.' };
  }
  return jsonOut_(out);
}

/* ---- Google sign-in -> own session ---- */
function apiVerifyGoogle_(idToken) {
  if (!idToken || typeof idToken !== 'string' || idToken.length > 4000) return null;
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return null;
  var t = JSON.parse(res.getContentText());
  if (t.aud !== API_CLIENT_ID) return null;
  if (String(t.email_verified) !== 'true') return null;
  if (Number(t.exp) * 1000 < Date.now()) return null;
  var email = String(t.email || '').toLowerCase();
  if (!email) return null;
  return { email: email, name: t.name || '' };
}
function apiLogin_(req) {
  var g = apiVerifyGoogle_(req.credential);
  if (!g) return { ok: false, error: 'Google sign-in could not be verified. Try again.' };
  var entry = apiAccessOf_(g.email);
  if (!entry) {
    apiLogDenied_(g.email, 'not ticked for ' + ACCESS.app);
    return { ok: false, error: 'This Google account is not allowed to use the board. Ask Gold to add it.' };
  }
  return { ok: true, token: apiMakeToken_(g.email), email: g.email, name: entry.name || g.name || '', role: entry.role || 'user' };
}

/* ---- session token: base64url(json).hmac, secret in script properties ---- */
function apiSecret_() {
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty('SESSION_SECRET');
  if (!s) {
    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      s = props.getProperty('SESSION_SECRET');
      if (!s) { s = Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid(); props.setProperty('SESSION_SECRET', s); }
    } finally { lock.releaseLock(); }
  }
  return s;
}
function apiSign_(payload) {
  var sig = Utilities.computeHmacSha256Signature(payload, apiSecret_());
  return Utilities.base64EncodeWebSafe(sig).replace(/=+$/, '');
}
function apiMakeToken_(email) {
  var p = Utilities.base64EncodeWebSafe(JSON.stringify({ e: email, x: Date.now() + SESSION_DAYS * 86400000 }));
  return p + '.' + apiSign_(p);
}
// Returns the email, or '' when the token is bad, expired, or the person is no longer ticked.
function apiCheckToken_(token) {
  try {
    if (!token || typeof token !== 'string' || token.length > 1000) return '';
    var parts = token.split('.');
    if (parts.length !== 2) return '';
    if (apiSign_(parts[0]) !== parts[1]) return '';
    var raw = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
    var d = JSON.parse(raw);
    if (!d.e || Number(d.x) < Date.now()) return '';
    return apiAccessOf_(String(d.e).toLowerCase()) ? String(d.e).toLowerCase() : '';
  } catch (err) { return ''; }
}

/* ---- allow-list: tab APP ACCESS, column "Tech Projects" ---- */
function apiAccessList_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('acl');
  if (hit) { try { return JSON.parse(hit); } catch (e0) {} }
  var list = null;
  try {
    var sh = SpreadsheetApp.openById(ACCESS.wb).getSheetByName(ACCESS.tab);
    var vals = sh.getRange(ACCESS.header, 1, Math.max(sh.getLastRow() - ACCESS.header + 1, 1), Math.max(sh.getLastColumn(), 4)).getValues();
    var hdr = vals[0], col = -1;
    for (var c = 0; c < hdr.length; c++) { if (String(hdr[c]).trim() === ACCESS.app) { col = c; break; } }
    if (col < 0) throw new Error('column not found');
    list = {};
    for (var r = 1; r < vals.length; r++) {
      var em = String(vals[r][0] || '').trim().toLowerCase();
      if (em && vals[r][col] === true) list[em] = { name: String(vals[r][1] || ''), role: String(vals[r][2] || 'user') };
    }
    cache.put('acl', JSON.stringify(list), 120);
    // 6 h last-good copy (CacheService max)
    cache.put('acl_last', JSON.stringify(list), 21600);
  } catch (err) {
    var last = cache.get('acl_last');
    if (last) { try { list = JSON.parse(last); } catch (e1) { list = null; } }
    else list = null;
  }
  return list;
}
function apiAccessOf_(email) {
  var list = apiAccessList_();
  if (!list) return null;          // fail closed
  return list[String(email || '').toLowerCase()] || null;
}
function apiLogDenied_(email, why) {
  try {
    var cache = CacheService.getScriptCache();
    var key = 'deny_' + email;
    if (cache.get(key)) return;
    cache.put(key, '1', 300);
    var sh = SpreadsheetApp.openById(ACCESS.wb).getSheetByName(ACCESS.log);
    if (!sh) return;
    var safe = function (s) { s = String(s || ''); return /^[=+\-@]/.test(s) ? "'" + s : s; };
    sh.appendRow([Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd HH:mm:ss'), ACCESS.app, safe(email), safe(why)]);
  } catch (err) { Logger.log('logDenied failed: ' + (err && err.message || err)); }
}

/* ---- rpc: one board function per call ---- */
function apiRpc_(req) {
  var email = apiCheckToken_(req.session);
  if (!email) return { ok: false, error: 'SESSION_EXPIRED' };
  var fn = req.fn;
  if (typeof fn !== 'string' || !Object.prototype.hasOwnProperty.call(apiFunctions_, fn)) return { ok: false, error: 'Unknown function.' };
  var args = req.args;
  if (!Array.isArray(args) || args.length > 4) return { ok: false, error: 'Bad arguments.' };
  CURRENT_USER_ = email;
  try {
    var f = fn === 'pb_getBoard' ? loadBoard_ : this[fn] || (typeof globalThis !== 'undefined' ? globalThis[fn] : null);
    if (typeof f !== 'function') return { ok: false, error: 'Unknown function.' };
    var result = f.apply(null, args);
    return { ok: true, result: result === undefined ? null : result };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 500) };
  } finally {
    CURRENT_USER_ = '';
  }
}
