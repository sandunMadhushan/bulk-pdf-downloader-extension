// ---- Generic page scan (v1 behavior, extended in v2.1/2.2/2.6) -------------
// Runs inside every frame of the target page that the extension can reach.
// Must be fully self-contained (no outside references) because
// chrome.scripting.executeScript injects it as-is.
//
// Each result is either "sure" (the URL, link attributes or Moodle icon say
// it is a PDF) or a guess (the link only hints at it). Same-origin guesses
// are checked with a HEAD request; whatever can't be checked is listed
// unticked.
async function scanPageForPdfs() {
  const CHECK_LIMIT = 40;
  const CHECK_BATCH = 8;
  const CHECK_TIMEOUT_MS = 4000;
  const CHECK_DEADLINE_MS = 6000;
  const FILE_PARAMS = /^(file|filename|fname|f|name|attachment|download|doc|document|path|filepath|pdf)$/i;
  // "PDF", "[pdf]", "Download PDF (2 MB)" -- useless as a filename.
  const GENERIC_LABEL = /^[\[(\s]*(?:(?:download|view|open|get|read|full[\s-]?text|here|click here|link|file|pdf)[\s:\-]*)+(?:\([^)]*\))?[\])\s]*$/i;

  function decode(text) {
    try {
      return decodeURIComponent(text);
    } catch (e) {
      return text; // a stray "%" must not abort the whole scan
    }
  }

  function parseUrl(raw, base) {
    try {
      const u = new URL(raw, base || location.href);
      return /^(https?|file):$/.test(u.protocol) ? u : null;
    } catch (e) {
      return null;
    }
  }

  function lastSegment(u) {
    return decode(u.pathname.split("/").filter(Boolean).pop() || "");
  }

  // What the URL alone says: { url, name, sure } or null.
  function pdfFromUrl(u) {
    if (u.pathname.toLowerCase().endsWith(".pdf")) return { url: u.href, name: lastSegment(u), sure: true };

    // pdf.js / Google-style viewers: the real file is in a parameter.
    if (/viewer|gview/i.test(u.pathname)) {
      for (const key of ["file", "url", "src"]) {
        const value = u.searchParams.get(key);
        const inner = value && parseUrl(value, u.href);
        if (inner && inner.pathname.toLowerCase().endsWith(".pdf")) {
          return { url: inner.href, name: lastSegment(inner), sure: true };
        }
      }
    }

    // download.php?file=paper.pdf
    for (const [key, value] of u.searchParams) {
      if (FILE_PARAMS.test(key) && /\.pdf$/i.test(value)) {
        return { url: u.href, name: value.split(/[\\/]/).pop(), sure: true };
      }
    }

    // /pdf/2301.00001 (arXiv), /doi/pdf/10.1145/..., /articles/123/pdf
    const segments = u.pathname.toLowerCase().split("/").filter(Boolean);
    const at = segments.findIndex((s) => s === "pdf" || s === "pdfdirect" || s === "epdf");
    if (at >= 0) {
      const isLast = at === segments.length - 1;
      const id = u.searchParams.get("id");
      const numbered = /\d/.test(segments.slice(at + 1).join("/"));
      if (numbered || (isLast && (id || /\d/.test(segments.slice(0, at).join("/"))))) {
        const name = isLast ? id || segments[at - 1] || "" : lastSegment(u);
        return { url: u.href, name, sure: false };
      }
    }
    return null;
  }

  // CONFIRMED against a live Moodle 4.x/Boost course page (real console
  // output) that class-name matching (anything starting with "activity")
  // is NOT reliable: the title wrapper itself uses classes like
  // "activityname" / "activitytitle", which also start with "activity" and
  // sit BETWEEN the link and the actual shared container -- so matching by
  // class prefix stops one or two levels too early, before ever reaching
  // an ancestor that has the icon as a descendant. The icon
  // (div.activity-icon) and the title (div.activity-name-area) are
  // siblings under a common wrapper (div.activity-grid) several levels up;
  // there's no reliable class name to target directly across themes, so
  // instead walk up until an ancestor actually *contains* an <img>
  // anywhere inside it -- structural, not name-based, so it isn't tripped
  // up by any particular theme's class-naming scheme.
  function findIconContainer(el) {
    let node = el;
    for (let d = 0; node && d < 10; d++, node = node.parentElement) {
      if (node.querySelector && node.querySelector("img[src]")) return node;
    }
    return null;
  }

  // Walking far up for an icon is only safe for Moodle activity links. On an
  // arbitrary site it reaches page-wide containers, where one PDF icon would
  // mark every link as a PDF -- so there the icon must belong to the link.
  function ownIconContainer(a) {
    if (a.querySelector("img[src]")) return a;
    const parent = a.parentElement;
    return parent && parent.querySelectorAll("a[href]").length === 1 && parent.querySelector("img[src]") ? parent : null;
  }

  function isMoodleActivity(u) {
    return /\/mod\/[a-z]+\/view\.php$/i.test(u.pathname);
  }

  function hasPdfIcon(a, u) {
    const container = isMoodleActivity(u) ? findIconContainer(a) : ownIconContainer(a);
    const img = container && container.querySelector("img[src]");
    if (!img) return false;
    // Use the URL's pathname, not the raw src string -- Moodle's icon URLs
    // often carry a query string (e.g. ".../f/pdf?filtericon=1") that a
    // plain substring/regex check on the full src can trip over.
    let path;
    try {
      path = new URL(img.src, location.href).pathname;
    } catch (e) {
      path = img.src || "";
    }
    if (/\/f\/pdf(?:[-_.]|$)/i.test(path)) return true;
    const alt = (img.alt || "").toLowerCase();
    return /\bpdf\b/i.test(alt);
  }

  // Moodle appends screen-reader-only text to activity links (e.g.
  // `<span class="accesshide"> File</span>`), which would otherwise leak
  // into the suggested filename as a trailing "File"/"Folder"/etc.
  function cleanLabel(a) {
    const clone = a.cloneNode(true);
    clone.querySelectorAll(".accesshide, .sr-only, .visually-hidden").forEach((n) => n.remove());
    return clone.textContent.replace(/\s+/g, " ").trim();
  }

  // CONFIRMED against a live Moodle 4.x course page (lms.aps.rjt.ac.lk, the
  // 466-PDF "E-Library - Department of Computing" course): every activity
  // sits inside `<li class="section" data-sectionname="...">`, and the
  // attribute holds the clean section title (the visible heading also
  // carries "Collapse"/"Expand" button text). All enclosing sections are
  // collected, outermost first, so Moodle 4.5+ nested subsections become
  // nested folders too.
  function sectionNames(el) {
    const names = [];
    const SECTION = "li.section, [data-sectionname]";
    for (let node = el.closest(SECTION); node; node = node.parentElement && node.parentElement.closest(SECTION)) {
      let name = node.getAttribute("data-sectionname");
      if (!name) {
        const title = node.querySelector(".sectionname, [data-for='section_title']");
        if (title) name = cleanLabel(title);
      }
      if (name && name.trim()) names.unshift(name.replace(/\s+/g, " ").trim());
    }
    return names;
  }

  // CONFIRMED on the same page: a section's own title link sits in the
  // section header, and walking up from it reaches the whole section --
  // which contains the PDF icons of the files inside it. So every section
  // title was being picked up as a "PDF" (57 bogus entries out of 523,
  // each of which then failed as an HTML page). Section headers and the
  // course-index drawer only ever link to sections/activities that also
  // appear in the main content, so they're skipped for icon detection.
  const NOT_A_FILE_LINK = ".sectionname, [data-for='section_title'], .course-section-header, .courseindex";

  // The page itself is the PDF (a tab or frame showing the built-in viewer).
  if (document.contentType === "application/pdf") {
    const here = new URL(location.href);
    return { title: document.title, items: [{ url: here.href, label: lastSegment(here), sections: [], sure: true }] };
  }

  const found = new Map();

  // The same resource can be linked twice (e.g. Moodle's course-index
  // drawer and the main course content) -- keep whichever copy knows its
  // section, and the first useful label.
  function addFound(url, label, sections, sure, urlName) {
    const name = label && !GENERIC_LABEL.test(label) ? label : "";
    const existing = found.get(url);
    if (!existing) {
      found.set(url, { url, name, urlName, sections, sure });
      return;
    }
    if (!existing.name && name) existing.name = name;
    if (existing.sections.length === 0 && sections.length > 0) existing.sections = sections;
    existing.sure = existing.sure || sure;
  }

  const here = location.href.split("#")[0];

  document.querySelectorAll("a[href]").forEach((a) => {
    const u = parseUrl(a.getAttribute("href"));
    if (!u) return;
    const label = cleanLabel(a);
    const fromUrl = pdfFromUrl(u);
    if (fromUrl && fromUrl.sure) {
      addFound(fromUrl.url, label, sectionNames(a), true, fromUrl.name);
      return;
    }
    if (u.href.split("#")[0] === here || a.closest(NOT_A_FILE_LINK)) return;

    const downloadName = a.getAttribute("download") || "";
    const declared = (a.getAttribute("type") || "").toLowerCase() === "application/pdf" || /\.pdf$/i.test(downloadName);
    // e.g. a Moodle "mod/resource/view.php?id=123" wrapper link
    const icon = hasPdfIcon(a, u);
    const moodleFile = icon && !!label && isMoodleActivity(u);
    const hint = [label, a.getAttribute("title"), a.getAttribute("aria-label")].join(" ");

    if (declared || moodleFile) {
      addFound(u.href, label, sectionNames(a), true, downloadName || lastSegment(u));
    } else if (fromUrl || icon || /\bpdf\b/i.test(hint)) {
      addFound(u.href, label, sectionNames(a), false, fromUrl ? fromUrl.name : lastSegment(u));
    }
  });

  document.querySelectorAll("embed[src], object[data], iframe[src]").forEach((el) => {
    const u = parseUrl(el.getAttribute("src") || el.getAttribute("data") || "");
    if (!u) return;
    const fromUrl = pdfFromUrl(u);
    if ((el.getAttribute("type") || "").toLowerCase() === "application/pdf") {
      addFound(u.href, "", sectionNames(el), true, lastSegment(u));
    } else if (fromUrl) {
      addFound(fromUrl.url, "", sectionNames(el), fromUrl.sure, fromUrl.name);
    }
  });

  // Check guesses against what the server says the link is.
  async function verify(item) {
    if (new URL(item.url).origin !== location.origin) return; // can't ask cross-origin
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
    try {
      const res = await fetch(item.url, { method: "HEAD", credentials: "same-origin", signal: controller.signal });
      if (!res.ok) return; // HEAD refused -- leave it unverified
      const type = (res.headers.get("content-type") || "").toLowerCase();
      const disposition = res.headers.get("content-disposition") || "";
      if (type.includes("application/pdf") || /\.pdf\b/i.test(disposition)) item.sure = true;
      else if (type.startsWith("text/html")) found.delete(item.url); // an ordinary page
    } catch (e) {
      /* unverified */
    } finally {
      clearTimeout(timer);
    }
  }

  const guesses = Array.from(found.values()).filter((item) => !item.sure).slice(0, CHECK_LIMIT);
  const deadline = Date.now() + CHECK_DEADLINE_MS;
  for (let i = 0; i < guesses.length && Date.now() < deadline; i += CHECK_BATCH) {
    await Promise.all(guesses.slice(i, i + CHECK_BATCH).map(verify));
  }

  // Used to name the combined zip, e.g. "E-Library - Department of Computing.zip".
  const heading = document.querySelector(".page-header-headings h1, #page-header h1, h1");
  const title = (heading && heading.textContent.replace(/\s+/g, " ").trim()) || document.title || "";

  const items = Array.from(found.values(), ({ url, name, urlName, sections, sure }) => ({
    url,
    label: name || urlName || "",
    sections,
    sure,
  }));
  return { title, items };
}

// ---- Folder layout from Moodle section names --------------------------------
// The past-paper course this was built against has ~60 flat sections whose
// names carry the whole hierarchy, in many inconsistent spellings:
//   "B.Sc in Applied Sciences First Year - Semester II Examination - Oct / Nov 2025"
//   "B.Sc. (Four- year) Degree in Applied Sciences Fourth Year - Semester - I Examination - September/October 2019"
//   "... First Year - Pre Semester Examination - Oct 2024"
//   "... Second Year Semester - II Examination April/May 2015 & Semester - I Examination October/November 2015"
// Those become  Year 1/Semester 2/2025 Oct-Nov,  Year 4/Semester 1/2019 Sep-Oct,
// Year 1/Pre Semester/2024 Oct,  Year 2/Semester 1 & 2/2015 Apr-May & Oct-Nov.
// A section name that doesn't look like an exam sitting (no study year or
// semester, or no exam date) is used as a single folder as-is, so ordinary
// courses ("Week 1", "Topic 3") still get one folder per section.
const STUDY_YEAR_WORDS = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, fifth: 5, "5th": 5 };
const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];
const ROMAN_NUMERALS = { i: 1, ii: 2, iii: 3, iv: 4 };

function parseStudyYear(text) {
  let m = text.match(/\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\s*-?\s*year\b/i);
  if (m) return STUDY_YEAR_WORDS[m[1].toLowerCase()];
  m = text.match(/\b(?:year|level)\s*-?\s*([1-5])\b/i);
  return m ? Number(m[1]) : null;
}

// 0 = pre-semester, 1..4 = semester number, null = not mentioned.
function parseSemester(text) {
  if (/\bpre[\s-]*semester\b/i.test(text)) return 0;
  let m = text.match(/\bsemester\s*[-:]?\s*(iv|iii|ii|i|[1-4])\b/i);
  if (m) return ROMAN_NUMERALS[m[1].toLowerCase()] || Number(m[1]);
  m = text.match(/\b(first|second|1st|2nd)\s+semester\b/i);
  return m ? STUDY_YEAR_WORDS[m[1].toLowerCase()] : null;
}

// Month words are matched as prefixes of the full name so the course's
// abbreviations ("Nove", "Dece", "Sept", "Mar") all count.
function parseSession(text) {
  const years = text.match(/\b(?:19|20)\d{2}\b/g);
  const months = [];
  for (const word of text.match(/[a-z]+/gi) || []) {
    if (word.length < 3) continue;
    const index = MONTH_NAMES.findIndex((month) => month.startsWith(word.toLowerCase()));
    if (index < 0) continue;
    const label = MONTH_NAMES[index][0].toUpperCase() + MONTH_NAMES[index].slice(1, 3);
    if (months[months.length - 1] !== label) months.push(label);
  }
  return { year: years ? years[years.length - 1] : null, months };
}

function semesterLabel(semesters) {
  if (semesters.length === 1) return semesters[0] === 0 ? "Pre Semester" : `Semester ${semesters[0]}`;
  const numbered = semesters.filter((s) => s > 0);
  const parts = [];
  if (semesters.includes(0)) parts.push("Pre Semester");
  if (numbered.length) parts.push(`Semester ${numbered.join(" & ")}`);
  return parts.join(" & ");
}

function sessionLabel(sessions) {
  const known = sessions.filter((s) => s.year || s.months.length);
  if (known.length === 0) return null;
  const years = [...new Set(known.map((s) => s.year).filter(Boolean))];
  if (years.length <= 1) {
    const months = known.map((s) => s.months.join("-")).filter(Boolean).join(" & ");
    return [years[0], months].filter(Boolean).join(" ");
  }
  return known.map((s) => [s.year, s.months.join("-")].filter(Boolean).join(" ")).join(" & ");
}

function sanitizeFolderName(name) {
  return name
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 100);
}

function foldersForSection(name) {
  const studyYear = parseStudyYear(name);
  // Combined sittings ("Semester II ... 2015 & Semester I ... 2015") are
  // parsed per "&"-separated part so each keeps its own semester and date.
  const parts = name.split("&").map((part) => ({ semester: parseSemester(part), session: parseSession(part) }));
  const semesters = [...new Set(parts.map((p) => p.semester).filter((s) => s !== null))].sort((a, b) => a - b);
  const session = sessionLabel(parts.map((p) => p.session));

  if ((studyYear === null && semesters.length === 0) || !session) return [sanitizeFolderName(name)];

  const folders = [];
  if (studyYear !== null) folders.push(`Year ${studyYear}`);
  if (semesters.length) folders.push(semesterLabel(semesters));
  folders.push(session);
  return folders.map(sanitizeFolderName);
}

function folderPathForSections(sections) {
  return sections
    .flatMap(foldersForSection)
    .filter(Boolean)
    .join("/");
}

// ---- Shared UI state ----------------------------------------------------
const listEl = document.getElementById("pdfList");
const emptyStateEl = document.getElementById("emptyState");
const selectAllEl = document.getElementById("selectAllCheckbox");
const countLabelEl = document.getElementById("countLabel");
const filterEl = document.getElementById("filterInput");
const downloadBtn = document.getElementById("downloadBtn");
const statusEl = document.getElementById("statusText");
const rescanBtn = document.getElementById("rescanBtn");
const titleEl = document.getElementById("titleText");
const typeChipsEl = document.getElementById("typeChips");
const deepScanBtn = document.getElementById("deepScanBtn");
const failuresBox = document.getElementById("failuresBox");
const failuresHeading = document.getElementById("failuresHeading");
const failuresList = document.getElementById("failuresList");

let mode = "generic"; // 'generic' | 'classroom'
let activeTabId = null;
let items = []; // normalized: { key, filename, folder, type, postTitle, selected, payload }
let activeTypeFilter = "all";
let pageTitle = ""; // names the combined zip
let running = false; // a download job is active in background.js

// chrome.downloads rejects names containing control/invisible characters or
// starting with a dot, and the length cap must not cut off the extension.
function suggestFilename(label, index) {
  const base = (label || "")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/[\\/:*?"<>|~]/g, "_")
    .replace(/\.pdf$/i, "")
    .slice(0, 146)
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return `${base || `document-${index + 1}`}.pdf`;
}

// ---- Rendering ------------------------------------------------------------
function badgeLabel(type) {
  return { pdf: "PDF", doc: "Doc", slides: "Slides", sheet: "Sheet", unknown: "Other" }[type] || "";
}

function visibleItems() {
  const filterText = filterEl.value.trim().toLowerCase();
  return items.filter((it) => {
    if (activeTypeFilter !== "all" && it.type !== activeTypeFilter) return false;
    return !filterText || `${it.folder}/${it.filename}`.toLowerCase().includes(filterText);
  });
}

function render() {
  listEl.innerHTML = "";
  const visible = visibleItems();

  emptyStateEl.style.display = items.length === 0 ? "block" : "none";
  emptyStateEl.textContent =
    items.length === 0
      ? mode === "classroom"
        ? "No PDFs/Docs found yet — try Deep scan to load lazy content."
        : "No PDF links found on this page. Files hidden behind buttons, inside some viewers or in content embedded from another site can't be detected. If you can open a PDF in its own tab, click the icon there."
      : "No matches.";
  if (items.length > 0 && visible.length === 0) emptyStateEl.style.display = "block";

  visible.forEach((item) => {
    const li = document.createElement("li");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = item.selected;
    checkbox.addEventListener("change", () => {
      item.selected = checkbox.checked;
      updateFooterAndSelectAll();
    });

    const meta = document.createElement("div");
    meta.className = "pdfMeta";

    const nameRow = document.createElement("span");
    nameRow.className = "pdfName";
    nameRow.textContent = item.filename;
    nameRow.title = item.filename;
    if (item.type) {
      const badge = document.createElement("span");
      badge.className = `pdfBadge ${item.unverified ? "unknown" : item.type}`;
      badge.textContent = item.unverified ? "Unverified" : badgeLabel(item.type);
      if (item.unverified) badge.title = "This link may not be a PDF, so it starts unticked";
      nameRow.appendChild(badge);
    }

    const subLine = document.createElement("span");
    subLine.className = mode === "classroom" || item.folder ? "pdfPostTitle" : "pdfUrl";
    subLine.textContent =
      mode === "classroom" ? item.postTitle || "" : item.folder.replace(/\//g, " › ") || item.payload.url || "";
    subLine.title = subLine.textContent;

    meta.appendChild(nameRow);
    meta.appendChild(subLine);
    li.appendChild(checkbox);
    li.appendChild(meta);
    listEl.appendChild(li);
  });

  countLabelEl.textContent = `${items.length} file${items.length === 1 ? "" : "s"} found`;
}

function updateFooterAndSelectAll() {
  const visible = visibleItems();
  const selectedCount = items.filter((it) => it.selected).length;
  downloadBtn.textContent = running ? "Downloading…" : `Download selected (${selectedCount})`;
  downloadBtn.disabled = running || selectedCount === 0;
  const visSelected = visible.filter((it) => it.selected).length;
  selectAllEl.checked = visible.length > 0 && visSelected === visible.length;
  selectAllEl.indeterminate = visSelected > 0 && visSelected < visible.length;
}

// ---- Generic-page scanning ------------------------------------------------
function toGenericItem(found, index) {
  const filename = suggestFilename(found.label, index);
  const folder = folderPathForSections(found.sections || []);
  return {
    key: found.url,
    filename,
    folder,
    type: "pdf",
    postTitle: "",
    unverified: !found.sure,
    selected: found.sure,
    payload: { url: found.url, filename, folder, viewUrl: found.url },
  };
}

// The tab's own URL, for a tab showing a PDF the scan can't be injected into.
function pdfTabItems(tab) {
  let u;
  try {
    u = new URL(tab.url);
  } catch {
    return [];
  }
  if (!/\.pdf$/i.test(u.pathname) && !/\/pdf\/[^/]*\d/i.test(u.pathname)) return [];
  const label = u.pathname.split("/").filter(Boolean).pop();
  return [toGenericItem({ url: u.href, label, sections: [], sure: true }, 0)];
}

async function scanGeneric(tab) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: scanPageForPdfs,
    });
  } catch (e) {
    // One unreachable frame can fail the whole call -- try the page alone.
    results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: scanPageForPdfs });
  }
  results.sort((a, b) => a.frameId - b.frameId);

  const found = new Map();
  pageTitle = "";
  for (const { frameId, result } of results) {
    if (!result) continue;
    if (!frameId) pageTitle = result.title;
    for (const item of result.items) {
      if (!found.has(item.url)) found.set(item.url, item);
    }
  }
  items = Array.from(found.values()).map(toGenericItem);
}

// ---- Classroom scanning ----------------------------------------------------
function toClassroomItems(rawItems) {
  return rawItems.map((r) => ({
    key: r.id,
    filename: r.filename,
    folder: "",
    type: r.type,
    postTitle: r.postTitle,
    selected: r.type !== "unknown", // unknown files unselected by default -- may not be PDFs
    payload: {
      id: r.id,
      type: r.type,
      filename: r.filename,
      classFolder: r.className,
      viewUrl: `https://drive.google.com/file/d/${r.id}/view`,
    },
  }));
}

async function scanClassroom(tab, deep) {
  const messageType = deep ? "CLASSROOM_DEEP_SCAN" : "CLASSROOM_QUICK_SCAN";
  if (deep) {
    deepScanBtn.disabled = true;
    statusEl.textContent = "Expanding and scrolling the page…";
  }
  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: messageType });
    items = toClassroomItems((response && response.items) || []);
  } catch (e) {
    // Content script may not have loaded yet (e.g. page just navigated) --
    // fall back to whatever was last cached for this tab, if anything.
    statusEl.textContent = "Couldn't reach the page scanner — try Deep scan.";
  }
  if (deep) deepScanBtn.disabled = false;
}

// ---- Boot / mode detection --------------------------------------------------
async function scanActiveTab() {
  statusEl.textContent = "";
  emptyStateEl.style.display = "block";
  emptyStateEl.textContent = "Scanning page…";
  listEl.innerHTML = "";
  items = [];
  failuresBox.classList.add("hidden");
  downloadBtn.disabled = true;
  downloadBtn.textContent = "Download selected (0)";

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    statusEl.textContent = "No active tab.";
    return;
  }
  activeTabId = tab.id;

  let hostname = "";
  try {
    hostname = new URL(tab.url || "").hostname;
  } catch {
    /* ignore */
  }

  if (hostname === "classroom.google.com") {
    mode = "classroom";
    titleEl.textContent = "Bulk PDF Downloader — Classroom";
    typeChipsEl.classList.remove("hidden");
    deepScanBtn.classList.remove("hidden");
    await scanClassroom(tab, false);
  } else {
    mode = "generic";
    titleEl.textContent = "Bulk PDF Downloader";
    typeChipsEl.classList.add("hidden");
    deepScanBtn.classList.add("hidden");
    if (!/^https?:/i.test(tab.url || "")) {
      emptyStateEl.textContent = "This page can't be scanned (not http/https).";
      return;
    }
    try {
      await scanGeneric(tab);
    } catch (e) {
      items = pdfTabItems(tab);
      if (items.length === 0) {
        emptyStateEl.textContent = "Chrome doesn't allow extensions to read this page.";
        statusEl.textContent = String(e.message || e);
        return;
      }
    }
    if (items.length === 0) items = pdfTabItems(tab);
  }

  render();
  updateFooterAndSelectAll();
  const unverified = items.filter((it) => it.unverified).length;
  if (unverified) statusEl.textContent = `${unverified} unverified link${unverified === 1 ? " is" : "s are"} unticked.`;
}

function progressText(job) {
  if (job.stage === "saving") return "Saving zip…";
  return job.asZip ? `Fetching ${job.done} / ${job.total} for zip…` : `Downloading ${job.done} / ${job.total}…`;
}

function describeFailure(reason, source) {
  if (reason === "interstitial") {
    return source === "classroom"
      ? "Drive blocked automatic download"
      : "the site sent a web page instead of a PDF (you may need to sign in)";
  }
  if (/^SERVER_(FORBIDDEN|UNAUTHORIZED)/.test(reason)) return "the site refused access (sign in and try again)";
  if (reason === "SERVER_BAD_CONTENT") return "the site no longer has this file";
  if (/^(NETWORK|SERVER)_/.test(reason)) return "network or server problem";
  if (/^FILE_/.test(reason)) return "couldn't save to disk";
  if (reason === "USER_CANCELED") return "cancelled";
  return `download failed (${reason || "unknown error"})`;
}

function showResult(result) {
  const { zipped = 0, saved = 0, failed = 0, failures = [], error, source, asZip } = result;
  const parts = [];
  if (zipped) parts.push(`${zipped} in the zip`);
  if (saved) parts.push(asZip ? `${saved} saved separately` : `${saved} saved`);
  if (failed) parts.push(`${failed} failed`);
  statusEl.textContent = error ? `Failed: ${error}` : `Done — ${parts.join(", ")}.`;

  failuresBox.classList.toggle("hidden", failures.length === 0);
  failuresHeading.textContent = `${failed} file(s) need manual download:`;
  failuresList.innerHTML = "";
  failures.forEach((f) => {
    const li = document.createElement("li");
    if (f.viewUrl) {
      const a = document.createElement("a");
      a.href = "#";
      a.textContent = f.filename;
      a.title = "Open in a new tab so you can save it manually";
      a.addEventListener("click", (e) => {
        e.preventDefault();
        chrome.tabs.create({ url: f.viewUrl });
      });
      li.appendChild(a);
    } else {
      li.textContent = f.filename;
    }
    li.append(` — ${describeFailure(f.reason, source)}`);
    failuresList.appendChild(li);
  });
}

// The popup closes as soon as the user clicks elsewhere, while the download
// carries on in background.js -- pick the progress (or result) back up.
const RESULT_KEEP_MS = 10 * 60 * 1000;

async function restoreJobState() {
  const response = await chrome.runtime.sendMessage({ type: "GET_JOB_STATUS" }).catch(() => null);
  running = !!(response && response.job);
  if (running) {
    statusEl.textContent = progressText(response.job);
  } else {
    const { lastResult } = await chrome.storage.session.get("lastResult");
    if (lastResult && Date.now() - lastResult.finishedAt < RESULT_KEEP_MS) showResult(lastResult);
    await chrome.storage.session.remove("lastResult");
  }
  if (items.length > 0 || running) updateFooterAndSelectAll();
}

async function boot() {
  await scanActiveTab();
  await restoreJobState();
}

// ---- Event wiring -----------------------------------------------------------
selectAllEl.addEventListener("change", () => {
  const visible = visibleItems();
  visible.forEach((it) => (it.selected = selectAllEl.checked));
  render();
  updateFooterAndSelectAll();
});

filterEl.addEventListener("input", () => {
  render();
  updateFooterAndSelectAll();
});
rescanBtn.addEventListener("click", boot);

deepScanBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  await scanClassroom(tab, true);
  render();
  updateFooterAndSelectAll();
  statusEl.textContent = `Deep scan complete — ${items.length} file(s) found.`;
});

typeChipsEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".chip");
  if (!btn) return;
  typeChipsEl.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
  btn.classList.add("active");
  activeTypeFilter = btn.dataset.type;
  render();
  updateFooterAndSelectAll();
});

// 10+ files download as a single .zip instead of N separate files. Bundling
// needs the actual bytes, not just a save-to-disk trigger -- background.js
// gets those by running a fetch() *inside the scanned tab* (via
// chrome.scripting.executeScript), so the file has to be same-origin to
// that tab or it'd hit the same cross-origin restrictions a page's own
// script would. That's only guaranteed for generic-page (incl. Moodle)
// items, which is exactly what `mode === "generic"` covers -- Classroom
// items point at drive.google.com/docs.google.com, a different origin from
// the classroom.google.com tab they were scanned from, so those keep using
// the existing per-file chrome.downloads.download() path unconditionally.
const ZIP_THRESHOLD = 10;

downloadBtn.addEventListener("click", async () => {
  const selected = items.filter((it) => it.selected);
  if (selected.length === 0 || running) return;
  running = true;
  updateFooterAndSelectAll();
  failuresBox.classList.add("hidden");

  const payloads = selected.map((it) => it.payload);
  const asZip = mode === "generic" && selected.length >= ZIP_THRESHOLD;

  statusEl.textContent = progressText({ asZip, done: 0, total: selected.length });
  chrome.runtime.sendMessage(
    { type: "DOWNLOAD_PDFS", files: payloads, asZip, tabId: activeTabId, zipName: pageTitle, source: mode },
    (response) => {
      if (response && !response.started) statusEl.textContent = "A download is already running.";
    }
  );
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === "DOWNLOAD_PROGRESS") {
    running = true;
    statusEl.textContent = progressText(msg);
    updateFooterAndSelectAll();
  } else if (msg.type === "DOWNLOAD_COMPLETE") {
    running = false;
    showResult(msg);
    updateFooterAndSelectAll();
    chrome.storage.session.remove("lastResult");
  } else if (msg.type === "CLASSROOM_SCAN_PROGRESS" && mode === "classroom") {
    if (msg.status === "expanding") statusEl.textContent = "Expanding collapsed sections…";
    else if (msg.status === "scrolling") statusEl.textContent = "Scrolling to load more posts…";
  } else if (
    msg.type === "CLASSROOM_ITEMS_UPDATED" &&
    mode === "classroom" &&
    sender.tab &&
    sender.tab.id === activeTabId
  ) {
    // Live update while the popup is open and Classroom's own MutationObserver
    // picks up newly rendered content (e.g. user scrolling manually).
    items = toClassroomItems(msg.items);
    render();
    updateFooterAndSelectAll();
  }
});

boot();
