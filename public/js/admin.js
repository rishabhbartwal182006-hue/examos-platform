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
      <td>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-secondary view-log-btn" style="padding:5px 10px;font-size:12px;">View Log</button>
          <button class="btn download-pdf-btn" style="padding:5px 10px;font-size:12px;">Download PDF</button>
        </div>
      </td>
    `;
    tr.querySelector('.view-log-btn').addEventListener('click', () => loadViolations(s));
    tr.querySelector('.download-pdf-btn').addEventListener('click', () => downloadStudentPdf(s.id));
    tbody.appendChild(tr);
  });
}

async function downloadStudentPdf(sessionId) {
  const report = await api(`/api/admin/sessions/${sessionId}/report`);
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 40;
  const maxW = pageW - margin * 2;
  let y = 46;

  const ensureSpace = (needed = 40) => {
    if (y + needed > pageH - 44) {
      doc.addPage();
      y = 46;
    }
  };

  // Header Banner
  doc.setFillColor(37, 99, 235);
  doc.roundedRect(margin, y - 18, maxW, 56, 8, 8, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text('Student Assessment & Proctoring Report', margin + 16, y + 6);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(`${report.exam.title}  (${report.exam.code})`, margin + 16, y + 24);
  y += 58;

  // Student Summary Box
  const s = report.session;
  const pct = s.total > 0 && s.score !== null ? Math.round((s.score / s.total) * 100) : 0;
  doc.setFillColor(244, 247, 251);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(margin, y, maxW, 64, 6, 6, 'FD');

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text(`Student: ${s.studentName} (${s.studentId})`, margin + 14, y + 20);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(`Status: ${s.status}   |   Submitted: ${s.submittedAt || 'In Progress'}`, margin + 14, y + 38);
  doc.text(`Proctoring Strikes: ${s.strikeCount} / ${report.exam.maxStrikes}`, margin + 14, y + 54);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.setTextColor(37, 99, 235);
  const scoreText = s.score !== null ? `${s.score} / ${s.total} (${pct}%)` : 'Pending';
  doc.text(scoreText, pageW - margin - 14, y + 36, { align: 'right' });
  y += 84;

  // Question Breakdown
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('Question-by-Question Breakdown', margin, y);
  y += 16;

  for (const item of report.breakdown) {
    const promptLines = doc.splitTextToSize(`Q${item.number}. ${item.prompt}`, maxW - 24);
    const ansText = `Student Answer: ${item.selectedOptionText ?? 'Not Answered'}`;
    const corrText = `Correct Answer: ${item.correctOptionText}`;
    const ansLines = doc.splitTextToSize(ansText, maxW - 24);
    const corrLines = doc.splitTextToSize(corrText, maxW - 24);
    const boxH = (promptLines.length + ansLines.length + corrLines.length) * 13 + 24;

    ensureSpace(boxH + 10);

    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(item.isCorrect ? 134 : 252, item.isCorrect ? 239 : 165, item.isCorrect ? 172 : 165);
    doc.roundedRect(margin, y, maxW, boxH, 5, 5, 'FD');

    let cy = y + 16;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(15, 23, 42);
    doc.text(promptLines, margin + 12, cy);
    cy += promptLines.length * 13 + 2;

    doc.setFont('helvetica', 'normal');
    if (item.isCorrect) {
      doc.setTextColor(22, 163, 74);
    } else {
      doc.setTextColor(220, 38, 38);
    }
    doc.text(ansLines, margin + 12, cy);
    cy += ansLines.length * 13;

    doc.setTextColor(71, 85, 105);
    doc.text(corrLines, margin + 12, cy);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(item.isCorrect ? 22 : 220, item.isCorrect ? 163 : 38, item.isCorrect ? 74 : 38);
    doc.text(item.isCorrect ? 'CORRECT' : (item.selectedOptionText ? 'INCORRECT' : 'UNANSWERED'), pageW - margin - 12, y + 16, { align: 'right' });

    y += boxH + 10;
  }

  // Proctoring Log Section
  ensureSpace(60);
  y += 8;
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('Proctoring & Integrity Log', margin, y);
  y += 16;

  if (report.violations.length === 0) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(22, 163, 74);
    doc.text('Clean session — no proctoring warnings or tab switches recorded.', margin, y);
  } else {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    for (const v of report.violations) {
      const line = `[${v.timestamp}] (${v.severity.toUpperCase()}) ${v.type}: ${v.detail}`;
      const wrapped = doc.splitTextToSize(line, maxW);
      ensureSpace(wrapped.length * 12 + 6);
      doc.setTextColor(v.severity === 'warning' ? 185 : 100, v.severity === 'warning' ? 28 : 116, v.severity === 'warning' ? 28 : 139);
      doc.text(wrapped, margin, y);
      y += wrapped.length * 12 + 4;
    }
  }

  const safeName = `${s.studentId}_${s.studentName}_${report.exam.code}`.replace(/[^a-zA-Z0-9_-]+/g, '_');
  doc.save(`${safeName}_Report.pdf`);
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
