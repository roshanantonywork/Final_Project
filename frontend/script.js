/* ------------------------------------------------------------------
   EVA SMART - shared frontend helpers
   Loaded on every page. Talks to the Node.js Express backend (server.ts).
   Uses relative "/api/..." URLs, which works because server.ts serves
   this frontend folder itself (same origin, no CORS issues).
   ------------------------------------------------------------------ */

const API_BASE = "";

/* ---- Faculty auth (JWT stored in localStorage) ------------------- */

function saveToken(token) {
  localStorage.setItem("eva_token", token);
}

function getToken() {
  return localStorage.getItem("eva_token");
}

function clearToken() {
  localStorage.removeItem("eva_token");
}

function isLoggedIn() {
  return !!getToken();
}

/* Redirects to login.html if there's no faculty token or if user is not teacher. */
async function requireTeacherRole() {
  if (!isLoggedIn()) {
    window.location.href = "login.html";
    return;
  }
  try {
    const res = await authFetch("/api/auth/me");
    const user = await res.json();
    if (user.role !== "teacher") {
      clearToken();
      window.location.href = "login.html";
    }
  } catch (err) {
    clearToken();
    window.location.href = "login.html";
  }
}

async function requireOfficeRole() {
  if (!isLoggedIn()) {
    window.location.href = "office_login.html";
    return;
  }
  try {
    const res = await authFetch("/api/auth/me");
    const user = await res.json();
    if (user.role !== "office") {
      clearToken();
      window.location.href = "office_login.html";
    }
  } catch (err) {
    clearToken();
    window.location.href = "office_login.html";
  }
}

function logout() {
  clearToken();
  window.location.href = "20-0.html";
}

/* Wraps fetch() and attaches the Bearer token automatically. */
async function authFetch(path, options = {}) {
  const headers = options.headers ? { ...options.headers } : {};
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const response = await fetch(API_BASE + path, { ...options, headers });
  if (response.status === 401) {
    clearToken();
    window.location.href = "login.html";
    throw new Error("Session expired. Please log in again.");
  }
  return response;
}

/* ---- Student "login" (Student ID lookup, stored for result.html) - */

function saveStudentId(id) {
  sessionStorage.setItem("eva_student_id", id);
}

function getStudentId() {
  return sessionStorage.getItem("eva_student_id");
}

/* ---- Small UI helpers --------------------------------------------- */

function showMsg(el, text, kind) {
  el.textContent = text;
  el.className = "msg show " + (kind === "error" ? "msg-error" : "msg-success");
}

function hideMsg(el) {
  el.className = "msg";
  el.textContent = "";
}

function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleString();
  } catch (e) {
    return iso;
  }
}
