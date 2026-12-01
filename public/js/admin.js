const $ = (id) => document.getElementById(id);

const state = {
  pin: '',
  exams: [],
  activeExamId: null,
  creatingNew: false
};

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'x-teacher-pin': state.pin,
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

$('login-btn').addEventListener('click', async () => {
  const pin = $('teacher-pin').value.trim();
  $('login-error').textContent = '';
  try {
    await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin })
    }).then(async (r) => {
      if (!r.ok) {
        const d = await r.json();
        throw new Error(d.error || 'Invalid PIN');
      }
    });
    state.pin = pin;
    $('admin-login-card').classList.add('hidden');
    $('admin-main').classList.remove('hidden');
    await loadExams();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

$('teacher-pin').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('login-btn').click();
});

async function loadExams() {
  state.exams = await api('/api/admin/exams');
  const select = $('exam-select');
  select.innerHTML = '';
  state.exams.forEach((exam) => {
    const opt = document.createElement('option');
    opt.value = exam.id;
    opt.textContent = `${exam.code} — ${exam.title}`;
    select.appendChild(opt);
  });

  if (state.exams.length > 0) {
    if (!state.activeExamId || !state.exams.some((e) => e.id === state.activeExamId)) {
      state.activeExamId = state.exams[0].id;
    }
    select.value = state.activeExamId;
    populateEditor(state.exams.find((e) => e.id === state.activeExamId));
    await loadSessions();
  } else {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'No exams created yet';
    select.appendChild(opt);
    $('sessions-tbody').innerHTML =
      '<tr><td colspan="7" style="color:var(--muted);text-align:center;">No exams created yet.</td></tr>';
    $('new-exam-btn').click();
  }
}

function populateEditor(exam) {
  if (!exam) return;
  state.creatingNew = false;
  $('editor-heading').textContent = `Edit Exam: ${exam.code}`;
  $('edit-title').value = exam.title;
  $('edit-code').value = exam.code;
  $('edit-duration').value = exam.durationMinutes;
  $('edit-strikes').value = exam.maxStrikes;
  $('edit-shuffle-q').checked = exam.shuffleQuestions;
  $('edit-shuffle-o').checked = exam.shuffleOptions;
  $('edit-require-seb').checked = exam.requireSeb;
  $('edit-questions').value = JSON.stringify(exam.questions, null, 2);
}

$('exam-select').addEventListener('change', async () => {
  state.activeExamId = Number($('exam-select').value);
  populateEditor(state.exams.find((e) => e.id === state.activeExamId));
  $('violations-card').classList.add('hidden');
  await loadSessions();
});

$('new-exam-btn').addEventListener('click', () => {
  state.creatingNew = true;
  $('editor-heading').textContent = 'Create New Exam';
  $('edit-title').value = '';
  $('edit-code').value = '';
  $('edit-duration').value = '';
  $('edit-strikes').value = '';
  $('edit-shuffle-q').checked = true;
  $('edit-shuffle-o').checked = true;
  $('edit-require-seb').checked = false;
  $('edit-questions').value = '[]';
  $('save-status').textContent = '';
});

$('save-exam-btn').addEventListener('click', async () => {
  const btn = $('save-exam-btn');
  btn.disabled = true;
  $('save-status').textContent = '';
  try {
    const questions = JSON.parse($('edit-questions').value);
    const payload = {
      id: state.creatingNew ? undefined : state.activeExamId,
      title: $('edit-title').value.trim(),
      code: $('edit-code').value.trim().toUpperCase(),
      durationMinutes: Number($('edit-duration').value),
      maxStrikes: Number($('edit-strikes').value),
      shuffleQuestions: $('edit-shuffle-q').checked,
      shuffleOptions: $('edit-shuffle-o').checked,
      requireSeb: $('edit-require-seb').checked,
      questions
    };
    const res = await api('/api/admin/exams', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    state.creatingNew = false;
    state.activeExamId = res.id;
    $('save-status').style.color = '#4ade80';
    $('save-status').textContent = 'Saved successfully!';
    await loadExams();
  } catch (err) {
    $('save-status').style.color = '#f87171';
    $('save-status').textContent = 'Error: ' + err.message;
  } finally {
    btn.disabled = false;
  }
});

async function loadSessions() {
  if (!state.activeExamId) return;
  const sessions = await api(`/api/admin/exams/${state.activeExamId}/sessions`);
  const tbody = $('sessions-tbody');
  tbody.innerHTML = '';

  if (sessions.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="color:var(--muted);text-align:center;">No students have started this exam yet.</td></tr>';
    return;
  }

  sessions.forEach((s) => {
    const tr = document.createElement('tr');
    const strikeBadge =
      s.strike_count === 0
        ? `<span class="badge badge-ok">0</span>`
        : `<span class="badge badge-danger">${s.strike_count}</span>`;
    tr.innerHTML = `
      <td><strong>${s.student_id}</strong></td>
      <td>${s.student_name}</td>
      <td>${s.status}</td>
      <td>${s.score !== null ? `<strong>${s.score} / ${s.total}</strong>` : 'In progress'}</td>
      <td>${strikeBadge}</td>
      <td style="color:var(--muted);font-size:12px;">${s.started_at}</td>
      <td><button class="btn btn-secondary view-log-btn" style="padding:5px 10px;font-size:12px;">View Log</button></td>
    `;
    tr.querySelector('.view-log-btn').addEventListener('click', () => loadViolations(s));
    tbody.appendChild(tr);
  });
}

async function loadViolations(session) {
  const logs = await api(`/api/admin/sessions/${session.id}/violations`);
  $('violations-card').classList.remove('hidden');
  $('violations-title').textContent = `Proctoring Log — ${session.student_name} (${session.student_id})`;
  const tbody = $('violations-tbody');
  tbody.innerHTML = '';

  if (logs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="color:var(--muted);text-align:center;">Clean session — no violations recorded.</td></tr>';
    return;
  }

  logs.forEach((v) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td style="font-size:12px;color:var(--muted);">${v.timestamp}</td>
      <td><code>${v.type}</code></td>
      <td><span class="badge ${v.severity === 'warning' ? 'badge-danger' : 'badge-warn'}">${v.severity}</span></td>
      <td>${v.detail}</td>
    `;
    tbody.appendChild(tr);
  });
}

$('close-violations-btn').addEventListener('click', () => {
  $('violations-card').classList.add('hidden');
});

$('refresh-btn').addEventListener('click', loadSessions);

$('export-csv-btn').addEventListener('click', () => {
  if (!state.activeExamId) return;
  window.open(`/api/admin/exams/${state.activeExamId}/export.csv?pin=${encodeURIComponent(state.pin)}`, '_blank');
});

$('download-seb-btn').addEventListener('click', () => {
  if (!state.activeExamId) return;
  window.open(`/api/admin/exams/${state.activeExamId}/config.seb?pin=${encodeURIComponent(state.pin)}`, '_blank');
});
