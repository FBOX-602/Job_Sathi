const $ = s => document.querySelector(s);

const state = {
  supabaseClient: null,
  session: null,
  overview: {
    adminEmail: "",
    jobs: [],
    jobsError: null,
    orders: [],
    profiles: [],
    documents: []
  },
  editingJobId: null,
  activeTab: "circulars"
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function setToast(message, isError = false) {
  const el = $("#adminGlobalToast");
  if (!el) return;
  el.textContent = message || "";
  el.classList.toggle("is-error", Boolean(isError));
}

function setJobFormMsg(message, isError = false) {
  const el = $("#jobFormMsg");
  if (!el) return;
  el.textContent = message || "";
  el.classList.toggle("is-error", Boolean(isError));
}

function getAuthHeaders(extra = {}) {
  const token = state.session?.access_token;
  if (!token) return extra;
  return {
    ...extra,
    Authorization: `Bearer ${token}`
  };
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: getAuthHeaders({
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function showAuthGate(message = "") {
  $("#adminAuthGate").hidden = false;
  $("#adminDeniedBox").hidden = true;
  $("#adminDashboard").hidden = true;
  $("#adminIdentityBadge").hidden = true;
  $("#adminLogoutBtn").hidden = true;
  $("#adminRefreshBtn").hidden = true;
  if (message) $("#adminAuthStatus").textContent = message;
}

function showDeniedBox(email, message) {
  $("#adminAuthGate").hidden = true;
  $("#adminDeniedBox").hidden = false;
  $("#adminDashboard").hidden = true;
  $("#adminIdentityBadge").hidden = false;
  $("#adminIdentityBadge").textContent = email || "Signed In";
  $("#adminLogoutBtn").hidden = false;
  $("#adminRefreshBtn").hidden = true;
  if (message) $("#adminDeniedMsg").textContent = message;
}

function showDashboard(email) {
  $("#adminAuthGate").hidden = true;
  $("#adminDeniedBox").hidden = true;
  $("#adminDashboard").hidden = false;
  $("#adminIdentityBadge").hidden = false;
  $("#adminIdentityBadge").textContent = `Admin: ${email || ""}`;
  $("#adminLogoutBtn").hidden = false;
  $("#adminRefreshBtn").hidden = false;
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll("[data-admin-tab]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.adminTab === tabName);
  });
  $("#tabCirculars").hidden = tabName !== "circulars";
  $("#tabOrders").hidden = tabName !== "orders";
  $("#tabClients").hidden = tabName !== "clients";
}

function renderKpis() {
  const jobsList = state.overview.jobs || [];
  const ordersList = state.overview.orders || [];
  $("#kpiTotalJobs").textContent = String(jobsList.length);
  $("#kpiOpenJobs").textContent = String(
    jobsList.filter(j => j.isActive !== false && j.status === "open").length
  );
  $("#kpiSoonJobs").textContent = String(
    jobsList.filter(j => j.isActive !== false && j.status === "soon").length
  );
  $("#kpiTotalOrders").textContent = String(ordersList.length);
  $("#kpiPendingOrders").textContent = String(
    ordersList.filter(o => (o.payment_status || "Pending Verification") === "Pending Verification")
      .length
  );
}

function renderSchemaBanner() {
  const banner = $("#adminSchemaBanner");
  if (!banner) return;
  if (state.overview.jobsError) {
    banner.hidden = false;
    banner.innerHTML =
      `<strong>Supabase টেবিল সেটআপ বাকি আছে:</strong> <code>${esc(state.overview.jobsError)}</code> — ` +
      `অনুগ্রহ করে প্রজেক্টের <code>supabase/migrations/20261201000003_job_circulars.sql</code> ফাইলটি ` +
      `Supabase SQL Editor-এ Run করুন।`;
  } else {
    banner.hidden = true;
    banner.textContent = "";
  }
}

function categoryLabel(cat) {
  const map = {
    admin: "প্রশাসন (Admin)",
    education: "শিক্ষা (Education)",
    health: "স্বাস্থ্য (Health)",
    finance: "অর্থ ও ব্যাংক (Finance)"
  };
  return map[cat] || cat || "admin";
}

function renderJobsList() {
  const wrap = $("#adminJobsList");
  if (!wrap) return;

  const query = ($("#adminJobSearch")?.value || "").trim().toLowerCase();
  const filter = $("#adminJobFilter")?.value || "all";

  const filtered = (state.overview.jobs || []).filter(job => {
    if (filter === "active" && job.isActive === false) return false;
    if (filter === "inactive" && job.isActive !== false) return false;
    if (filter === "open" && job.status !== "open") return false;
    if (filter === "soon" && job.status !== "soon") return false;
    if (!query) return true;
    const hay = `${job.title} ${job.titleEn} ${job.org} ${job.orgEn} ${job.short} ${job.shortEn} ${job.ministry}`.toLowerCase();
    return hay.includes(query);
  });

  if (!filtered.length) {
    wrap.innerHTML = `<div class="empty-msg">কোনো চাকরির বিজ্ঞপ্তি পাওয়া যায়নি।</div>`;
    return;
  }

  wrap.innerHTML = filtered
    .map(job => {
      const isEditing = Number(state.editingJobId) === Number(job.id);
      const activeBadge =
        job.isActive === false
          ? `<span class="badge-draft">লুকানো (Hidden)</span>`
          : `<span class="badge-active">প্রকাশিত (Active)</span>`;
      const statusBadge =
        job.status === "soon"
          ? `<span class="badge badge-soon">শীঘ্রই শেষ</span>`
          : `<span class="badge badge-open">আবেদন চলছে</span>`;

      return `
        <article class="admin-job-item ${isEditing ? "is-editing" : ""}">
          <div class="admin-job-top">
            <div>
              <h3 class="admin-job-title">${esc(job.title)}</h3>
              <div class="admin-job-org">${esc(job.org)} (${esc(job.short || job.shortEn || "-")})</div>
            </div>
            <div class="admin-job-badges">
              ${activeBadge}
              ${statusBadge}
            </div>
          </div>

          <div class="admin-job-meta">
            <span>ক্যাটাগরি: <strong>${esc(categoryLabel(job.category))}</strong></span>
            <span>পদ: <strong>${esc(job.vacancies || "-")}</strong></span>
            <span>ফি: <strong>৳${Number(job.fee || 0)}</strong></span>
            <span>শেষ তারিখ: <strong>${esc(job.end || job.deadline || "-")}</strong></span>
          </div>

          <div class="admin-job-actions">
            <button class="btn btn-primary btn-xs" type="button" data-job-edit="${job.id}">
              এডিট করুন
            </button>
            <button class="btn btn-light btn-xs" type="button" data-job-toggle="${job.id}">
              ${job.isActive === false ? "পাবলিশ করুন" : "হাইড করুন"}
            </button>
            <button class="btn btn-danger-ghost btn-xs" type="button" data-job-delete="${job.id}">
              ডিলিট
            </button>
          </div>
        </article>
      `;
    })
    .join("");
}

function populateJobForm(job) {
  state.editingJobId = job ? job.id : null;
  $("#jobEditingId").value = job ? String(job.id) : "";
  $("#jobFormHeading").textContent = job
    ? `বিজ্ঞপ্তি এডিট করছেন (#${job.id})`
    : "নতুন চাকরির বিজ্ঞপ্তি যোগ করুন";
  $("#jobFormSubmitBtn").textContent = job ? "পরিবর্তন সেভ করুন" : "বিজ্ঞপ্তি প্রকাশ করুন";
  $("#jobFormCancelBtn").hidden = !job;

  $("#fTitle").value = job?.title || "";
  $("#fTitleEn").value = job?.titleEn || "";
  $("#fOrg").value = job?.org || "";
  $("#fOrgEn").value = job?.orgEn || "";
  $("#fShort").value = job?.short || "";
  $("#fShortEn").value = job?.shortEn || "";
  $("#fMinistry").value = job?.ministry || "";
  $("#fMinistryEn").value = job?.ministryEn || "";
  $("#fCategory").value = job?.category || "admin";
  $("#fStatus").value = job?.status || "open";
  $("#fVacancies").value = job?.vacancies || "";
  $("#fVacanciesEn").value = job?.vacanciesEn || "";
  $("#fGrade").value = job?.grade || "";
  $("#fGradeEn").value = job?.gradeEn || "";
  $("#fSalary").value = job?.salary || "";
  $("#fSalaryEn").value = job?.salaryEn || "";
  $("#fStart").value = job?.start || "";
  $("#fStartEn").value = job?.startEn || "";
  $("#fEnd").value = job?.end || "";
  $("#fEndEn").value = job?.endEn || "";
  $("#fDeadline").value = job?.deadline || "";
  $("#fDeadlineEn").value = job?.deadlineEn || "";
  $("#fFee").value = job?.fee !== undefined ? String(job.fee) : "";
  $("#fOfficial").value = job?.official || "";
  $("#fDescription").value = job?.description || "";
  $("#fDescriptionEn").value = job?.descriptionEn || "";
  $("#fDuties").value = job?.duties || "";
  $("#fDutiesEn").value = job?.dutiesEn || "";
  $("#fRequirements").value = Array.isArray(job?.requirements)
    ? job.requirements.join("\n")
    : job?.requirements || "";
  $("#fRequirementsEn").value = Array.isArray(job?.requirementsEn)
    ? job.requirementsEn.join("\n")
    : job?.requirementsEn || "";
  $("#fIsActive").checked = job ? job.isActive !== false : true;

  setJobFormMsg("");
  renderJobsList();
}

function collectJobFormPayload() {
  return {
    title: $("#fTitle").value.trim(),
    titleEn: $("#fTitleEn").value.trim(),
    org: $("#fOrg").value.trim(),
    orgEn: $("#fOrgEn").value.trim(),
    short: $("#fShort").value.trim(),
    shortEn: $("#fShortEn").value.trim(),
    ministry: $("#fMinistry").value.trim(),
    ministryEn: $("#fMinistryEn").value.trim(),
    category: $("#fCategory").value,
    status: $("#fStatus").value,
    vacancies: $("#fVacancies").value.trim(),
    vacanciesEn: $("#fVacanciesEn").value.trim(),
    grade: $("#fGrade").value.trim(),
    gradeEn: $("#fGradeEn").value.trim(),
    salary: $("#fSalary").value.trim(),
    salaryEn: $("#fSalaryEn").value.trim(),
    start: $("#fStart").value.trim(),
    startEn: $("#fStartEn").value.trim(),
    end: $("#fEnd").value.trim(),
    endEn: $("#fEndEn").value.trim(),
    deadline: $("#fDeadline").value.trim() || $("#fEnd").value.trim(),
    deadlineEn: $("#fDeadlineEn").value.trim() || $("#fEndEn").value.trim(),
    fee: Number($("#fFee").value || 0),
    official: $("#fOfficial").value.trim(),
    description: $("#fDescription").value.trim(),
    descriptionEn: $("#fDescriptionEn").value.trim(),
    duties: $("#fDuties").value.trim(),
    dutiesEn: $("#fDutiesEn").value.trim(),
    requirements: $("#fRequirements").value,
    requirementsEn: $("#fRequirementsEn").value,
    isActive: $("#fIsActive").checked
  };
}

function renderOrdersTable() {
  const tbody = $("#adminOrdersBody");
  if (!tbody) return;

  const q = ($("#adminOrderSearch")?.value || "").trim().toLowerCase();
  const profileByUser = new Map(
    (state.overview.profiles || []).map(p => [p.user_id, p])
  );

  const filtered = (state.overview.orders || []).filter(o => {
    if (!q) return true;
    const p = profileByUser.get(o.user_id);
    const hay = `${o.order_id} ${o.client_code} ${o.client_email} ${o.payer_number} ${o.transaction_id} ${p?.full_name || ""}`.toLowerCase();
    return hay.includes(q);
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="8">কোনো অর্ডার পাওয়া যায়নি।</td></tr>`;
    return;
  }

  const payOptions = ["Pending Verification", "Verified", "Rejected"];
  const workOptions = ["Pending", "Completed", "Rejected"];

  tbody.innerHTML = filtered
    .map(order => {
      const prof = profileByUser.get(order.user_id);
      const items = Array.isArray(order.job_items) ? order.job_items : [];
      const itemNames = items.map(i => i.title || i.titleEn || `Job #${i.id}`).join(", ");
      const created = order.created_at
        ? new Date(order.created_at).toLocaleString("en-GB", {
            dateStyle: "medium",
            timeStyle: "short"
          })
        : "-";

      const payVal = order.payment_status || "Pending Verification";
      const workVal = order.work_status || "Pending";

      return `
        <tr data-order-row="${esc(order.order_id)}">
          <td>
            <strong>${esc(order.order_id)}</strong><br />
            <small>${esc(created)}</small>
          </td>
          <td>
            <strong>${esc(prof?.full_name || order.client_code || "Client")}</strong><br />
            <small>${esc(order.client_code || "-")} • ${esc(order.client_email || "-")}</small>
          </td>
          <td>
            <div>${esc(itemNames || "-")}</div>
            <small>মোট: <strong>৳${Number(order.total_amount || 0)}</strong> (ফি ৳${Number(order.govt_fee_total || 0)} + চার্জ ৳${Number(order.service_charge || 0)})</small>
          </td>
          <td>
            <strong>${esc(order.payment_method || "-")}</strong><br />
            <small>প্রেরক: ${esc(order.payer_number || "-")}</small><br />
            <small>TrxID: <code>${esc(order.transaction_id || "-")}</code></small>
          </td>
          <td>
            <select class="admin-inline-select" data-order-pay="${esc(order.order_id)}">
              ${payOptions
                .map(
                  opt =>
                    `<option value="${esc(opt)}" ${payVal === opt ? "selected" : ""}>${esc(opt)}</option>`
                )
                .join("")}
            </select>
          </td>
          <td>
            <select class="admin-inline-select" data-order-work="${esc(order.order_id)}">
              ${workOptions
                .map(
                  opt =>
                    `<option value="${esc(opt)}" ${workVal === opt ? "selected" : ""}>${esc(opt)}</option>`
                )
                .join("")}
            </select>
          </td>
          <td>
            <input
              type="text"
              class="admin-inline-input"
              data-order-note="${esc(order.order_id)}"
              value="${esc(order.admin_notes || "")}"
              placeholder="নোট লিখুন..."
            />
          </td>
          <td>
            <button
              type="button"
              class="btn btn-primary btn-xs"
              data-order-save="${esc(order.order_id)}"
            >
              সেভ করুন
            </button>
          </td>
        </tr>
      `;
    })
    .join("");
}

function renderClientsTable() {
  const tbody = $("#adminClientsBody");
  if (!tbody) return;

  const q = ($("#adminClientSearch")?.value || "").trim().toLowerCase();
  const docsByUser = new Map();
  (state.overview.documents || []).forEach(doc => {
    const arr = docsByUser.get(doc.user_id) || [];
    arr.push(doc);
    docsByUser.set(doc.user_id, arr);
  });

  const filtered = (state.overview.profiles || []).filter(p => {
    if (!q) return true;
    const hay = `${p.client_code} ${p.full_name} ${p.email} ${p.phone} ${p.district} ${p.education}`.toLowerCase();
    return hay.includes(q);
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="5">কোনো ক্লায়েন্ট প্রোফাইল পাওয়া যায়নি।</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map(p => {
      const docs = docsByUser.get(p.user_id) || [];
      const docsHtml = docs.length
        ? `<div class="admin-doc-chip-list">${docs
            .map(
              d => `
              <div class="admin-doc-chip">
                <span>${esc(d.doc_type)}: ${esc(d.file_name)}</span>
                <button
                  type="button"
                  class="btn btn-light btn-xs"
                  data-doc-view="${esc(d.id)}"
                  data-doc-name="${esc(d.file_name)}"
                >
                  দেখুন
                </button>
              </div>`
            )
            .join("")}</div>`
        : `<small>কোনো ডকুমেন্ট নেই</small>`;

      return `
        <tr>
          <td><strong>${esc(p.client_code || "-")}</strong></td>
          <td>
            <strong>${esc(p.full_name || "Unnamed")}</strong><br />
            <small>${esc(p.email || "-")}</small>
          </td>
          <td>
            <div>${esc(p.phone || "-")}</div>
            <small>${esc(p.district || "-")}</small>
          </td>
          <td>${esc(p.education || "-")}</td>
          <td>${docsHtml}</td>
        </tr>
      `;
    })
    .join("");
}

async function loadOverview() {
  setToast("ডাটা লোড হচ্ছে...");
  try {
    const data = await apiJson("/api/admin/overview");
    state.overview = data;
    showDashboard(data.adminEmail);
    renderSchemaBanner();
    renderKpis();
    renderJobsList();
    renderOrdersTable();
    renderClientsTable();
    setToast(`আপডেটেড • ${new Date().toLocaleTimeString("en-GB")}`);
  } catch (err) {
    if (err.status === 403) {
      showDeniedBox(state.session?.user?.email || "", err.message);
      setToast("");
      return;
    }
    if (err.status === 401) {
      showAuthGate("দয়া করে আবার Google দিয়ে সাইন-ইন করুন।");
      return;
    }
    setToast(err.message, true);
  }
}

async function handleJobFormSubmit(e) {
  e.preventDefault();
  const payload = collectJobFormPayload();
  const editingId = $("#jobEditingId").value;
  const submitBtn = $("#jobFormSubmitBtn");
  submitBtn.disabled = true;
  setJobFormMsg("সেভ হচ্ছে...");

  try {
    if (editingId) {
      await apiJson(`/api/admin/jobs/${editingId}`, {
        method: "PUT",
        body: JSON.stringify(payload)
      });
      setJobFormMsg("বিজ্ঞপ্তি সফলভাবে আপডেট হয়েছে।");
      setToast("বিজ্ঞপ্তি আপডেট করা হয়েছে।");
    } else {
      await apiJson("/api/admin/jobs", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      setJobFormMsg("নতুন বিজ্ঞপ্তি সফলভাবে প্রকাশ হয়েছে।");
      setToast("নতুন বিজ্ঞপ্তি যোগ করা হয়েছে।");
    }
    populateJobForm(null);
    await loadOverview();
  } catch (err) {
    setJobFormMsg(err.message, true);
    setToast(err.message, true);
  } finally {
    submitBtn.disabled = false;
  }
}

async function handleToggleJobActive(jobId) {
  const job = (state.overview.jobs || []).find(j => Number(j.id) === Number(jobId));
  if (!job) return;
  try {
    await apiJson(`/api/admin/jobs/${jobId}`, {
      method: "PUT",
      body: JSON.stringify({
        ...job,
        isActive: job.isActive === false
      })
    });
    setToast(job.isActive === false ? "বিজ্ঞপ্তি পাবলিশ করা হয়েছে।" : "বিজ্ঞপ্তি হাইড করা হয়েছে।");
    await loadOverview();
  } catch (err) {
    setToast(err.message, true);
  }
}

async function handleDeleteJob(jobId) {
  const job = (state.overview.jobs || []).find(j => Number(j.id) === Number(jobId));
  if (!job) return;
  if (!window.confirm(`আপনি কি "${job.title}" বিজ্ঞপ্তিটি ডিলিট করতে চান?`)) return;

  try {
    await apiJson(`/api/admin/jobs/${jobId}`, { method: "DELETE" });
    if (Number(state.editingJobId) === Number(jobId)) {
      populateJobForm(null);
    }
    setToast("বিজ্ঞপ্তি ডিলিট করা হয়েছে।");
    await loadOverview();
  } catch (err) {
    setToast(err.message, true);
  }
}

async function handleOrderSave(orderId, btn) {
  const payEl = document.querySelector(`[data-order-pay="${CSS.escape(orderId)}"]`);
  const workEl = document.querySelector(`[data-order-work="${CSS.escape(orderId)}"]`);
  const noteEl = document.querySelector(`[data-order-note="${CSS.escape(orderId)}"]`);
  if (!payEl || !workEl) return;

  btn.disabled = true;
  btn.textContent = "সেভ হচ্ছে...";
  try {
    const data = await apiJson(`/api/admin/orders/${encodeURIComponent(orderId)}`, {
      method: "PATCH",
      body: JSON.stringify({
        payment_status: payEl.value,
        work_status: workEl.value,
        admin_notes: noteEl ? noteEl.value.trim() : ""
      })
    });
    setToast(
      data.sheetUpdated
        ? `অর্ডার ${orderId} আপডেট হয়েছে (DB + Google Sheet)`
        : `অর্ডার ${orderId} DB-তে আপডেট হয়েছে`
    );
    await loadOverview();
  } catch (err) {
    setToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "সেভ করুন";
  }
}

async function handleViewClientDoc(docId, fileName) {
  try {
    setToast(`${fileName || "Document"} খোলা হচ্ছে...`);
    const res = await fetch(`/api/admin/documents/${encodeURIComponent(docId)}/file?inline=1`, {
      headers: getAuthHeaders()
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Failed to load document (${res.status})`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    setToast("");
  } catch (err) {
    setToast(err.message, true);
  }
}

function bindEvents() {
  document.querySelectorAll("[data-admin-tab]").forEach(btn => {
    btn.addEventListener("click", () => switchTab(btn.dataset.adminTab));
  });

  $("#adminGoogleLoginBtn")?.addEventListener("click", async () => {
    if (!state.supabaseClient) return;
    await state.supabaseClient.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: `${window.location.origin}/admin.html`
      }
    });
  });

  $("#adminLogoutBtn")?.addEventListener("click", async () => {
    if (!state.supabaseClient) return;
    await state.supabaseClient.auth.signOut();
    state.session = null;
    showAuthGate("লগআউট সম্পন্ন হয়েছে। আবার সাইন-ইন করতে পারেন।");
  });

  $("#adminSwitchAccountBtn")?.addEventListener("click", async () => {
    if (!state.supabaseClient) return;
    await state.supabaseClient.auth.signOut();
    await state.supabaseClient.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: `${window.location.origin}/admin.html`,
        queryParams: { prompt: "select_account" }
      }
    });
  });

  $("#adminRefreshBtn")?.addEventListener("click", () => loadOverview());

  $("#adminJobForm")?.addEventListener("submit", handleJobFormSubmit);
  $("#jobFormResetBtn")?.addEventListener("click", () => populateJobForm(null));
  $("#jobFormCancelBtn")?.addEventListener("click", () => populateJobForm(null));

  $("#adminJobSearch")?.addEventListener("input", renderJobsList);
  $("#adminJobFilter")?.addEventListener("change", renderJobsList);
  $("#adminOrderSearch")?.addEventListener("input", renderOrdersTable);
  $("#adminClientSearch")?.addEventListener("input", renderClientsTable);

  $("#adminJobsList")?.addEventListener("click", e => {
    const editBtn = e.target.closest("[data-job-edit]");
    if (editBtn) {
      const job = (state.overview.jobs || []).find(
        j => Number(j.id) === Number(editBtn.dataset.jobEdit)
      );
      if (job) {
        populateJobForm(job);
        window.scrollTo({ top: 180, behavior: "smooth" });
      }
      return;
    }

    const toggleBtn = e.target.closest("[data-job-toggle]");
    if (toggleBtn) {
      handleToggleJobActive(Number(toggleBtn.dataset.jobToggle));
      return;
    }

    const delBtn = e.target.closest("[data-job-delete]");
    if (delBtn) {
      handleDeleteJob(Number(delBtn.dataset.jobDelete));
    }
  });

  $("#adminOrdersBody")?.addEventListener("click", e => {
    const saveBtn = e.target.closest("[data-order-save]");
    if (saveBtn) {
      handleOrderSave(saveBtn.dataset.orderSave, saveBtn);
    }
  });

  $("#adminClientsBody")?.addEventListener("click", e => {
    const viewBtn = e.target.closest("[data-doc-view]");
    if (viewBtn) {
      handleViewClientDoc(viewBtn.dataset.docView, viewBtn.dataset.docName);
    }
  });
}

async function initAdmin() {
  bindEvents();

  if (!window.supabase) {
    showAuthGate("Supabase client লোড করা যায়নি।");
    return;
  }

  try {
    const cfgRes = await fetch("/api/public-config");
    if (!cfgRes.ok) throw new Error("Server config unavailable");
    const cfg = await cfgRes.json();
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      showAuthGate("Supabase পরিবেশ কনফিগারেশন অনুপস্থিত।");
      return;
    }

    state.supabaseClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);

    const { data: sessData } = await state.supabaseClient.auth.getSession();
    state.session = sessData?.session || null;

    if (state.session) {
      await loadOverview();
    } else {
      showAuthGate("সাইন-ইন করতে উপরের Google বাটনে ক্লিক করুন।");
    }

    state.supabaseClient.auth.onAuthStateChange(async (_event, session) => {
      state.session = session || null;
      if (state.session) {
        await loadOverview();
      } else {
        showAuthGate("সাইন-ইন করতে উপরের Google বাটনে ক্লিক করুন।");
      }
    });
  } catch (err) {
    showAuthGate(err.message || "ইনিশিয়ালাইজ করতে সমস্যা হয়েছে।");
  }
}

initAdmin();
