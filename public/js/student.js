import { LockdownGuard } from '/js/lockdown.js';
import { WebcamProctor } from '/js/proctor.js';

const $ = (id) => document.getElementById(id);

const state = {
  sessionId: null,
  exam: null,
  questions: [],
  bonusQuestions: [],
  bonusUnlocked: false,
  answers: {},
  flagged: new Set(),
  currentIndex: 0,
  strikeCount: 0,
  maxStrikes: 3,
  remainingSeconds: 0,
  timerInterval: null,
  cameraReady: false,
  faceOk: false,
  submitting: false,
  proctor: null,
  lockdown: null,
  ws: null,
  frameInterval: null,
  lastFaceLabel: 'Face verified',
  scratchpadTimer: null
};

// Pre-fill exam code from URL ?code=XYZ (used by .seb config)
const params = new URLSearchParams(window.location.search);
if (params.get('code')) {
  $('exam-code').value = params.get('code').toUpperCase();
}

function playAlertBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = 660;
    gain.gain.value = 0.15;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.22);
  } catch {
    // ignore audio block
  }
}

function showToast(title, message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<strong>${title}</strong><div style="margin-top:4px">${message}</div>`;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 5500);
}

async function loadExamInfo() {
  const code = $('exam-code').value.trim();
  const box = $('exam-info-box');
  if (!code) {
    box.textContent = 'Enter an exam code to load exam rules.';
    return;
  }
  try {
    const res = await fetch(`/api/exams/${encodeURIComponent(code)}`);
    if (!res.ok) {
      box.innerHTML = `<span style="color:#f87171">Exam code "${code}" not found.</span>`;
      return;
    }
    const info = await res.json();
    box.innerHTML = `
      <strong style="color:var(--text)">${info.title}</strong><br/>
      Questions: <strong>${info.questionCount} MCQs</strong> &bull;
      Duration: <strong>${info.durationMinutes} mins</strong> &bull;
      Max Strikes: <strong>${info.maxStrikes}</strong>
      ${info.requireSeb ? '<br/><span style="color:#fbbf24">Safe Exam Browser (SEB) required</span>' : ''}
    `;
  } catch {
    box.textContent = 'Unable to reach exam server.';
  }
}

$('exam-code').addEventListener('change', loadExamInfo);
loadExamInfo();

function updateStartButton() {
  $('start-exam-btn').disabled = !(state.cameraReady && state.faceOk);
}

$('enable-cam-btn').addEventListener('click', async () => {
  const btn = $('enable-cam-btn');
  const badge = $('setup-face-badge');
  btn.disabled = true;
  btn.textContent = 'Initializing Camera & Face Model...';
  $('setup-error').textContent = '';

  try {
    state.proctor = new WebcamProctor({
      videoEl: $('setup-video'),
      canvasEl: $('setup-canvas'),
      onStatus: ({ ok, label }) => {
        state.faceOk = ok;
        state.lastFaceLabel = label;
        const targetBadge = state.sessionId ? $('exam-face-badge') : badge;
        targetBadge.textContent = label;
        targetBadge.className = `badge ${ok ? 'badge-ok' : 'badge-danger'}`;
        if (!state.sessionId) updateStartButton();
        else sendTelemetry();
      },
      onViolation: (type, detail) => reportViolation(type, detail, 'warning')
    });

    await state.proctor.initCamera();
    await state.proctor.initDetector();
    state.proctor.startPreviewLoop();
    state.cameraReady = true;
    btn.textContent = 'Camera Active';
  } catch (err) {
    $('setup-error').textContent = err.message || 'Camera access denied. Webcam is mandatory.';
    badge.textContent = 'Camera error';
    badge.className = 'badge badge-danger';
    btn.disabled = false;
    btn.textContent = 'Retry Camera Setup';
  }
});

async function reportViolation(type, detail, severity = 'warning') {
  if (!state.sessionId || state.submitting) return;
  if (severity === 'warning') {
    playAlertBeep();
  }

  try {
    const res = await fetch(`/api/sessions/${state.sessionId}/violation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, detail, severity })
    });
    const data = await res.json();
    state.strikeCount = data.strikeCount ?? state.strikeCount;
    updateStrikeBadge();

    if (severity === 'warning') {
      showToast(
        `Cheating Warning (Strike ${state.strikeCount}/${state.maxStrikes})`,
        detail
      );
    }

    if (data.shouldAutoSubmit) {
      showToast('Exam Auto-Submitting', 'Maximum cheating strikes exceeded.');
      await submitExam('auto_submit');
    }
  } catch {
    // ignore transient network error
  }
}

function updateStrikeBadge() {
  const badge = $('strike-badge');
  badge.textContent = `Strikes: ${state.strikeCount} / ${state.maxStrikes}`;
  if (state.strikeCount === 0) {
    badge.className = 'badge badge-ok';
  } else if (state.strikeCount < state.maxStrikes - 1) {
    badge.className = 'badge badge-warn';
  } else {
    badge.className = 'badge badge-danger';
  }
}

$('start-exam-btn').addEventListener('click', async () => {
  const code = $('exam-code').value.trim();
  const studentId = $('student-id').value.trim();
  const studentName = $('student-name').value.trim();
  $('setup-error').textContent = '';

  if (!code || !studentId || !studentName) {
    $('setup-error').textContent = 'Please fill in Exam Code, Student ID, and Full Name.';
    return;
  }

  $('start-exam-btn').disabled = true;
  try {
    const res = await fetch('/api/sessions/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, studentId, studentName })
    });
    const data = await res.json();
    if (!res.ok) {
      $('setup-error').textContent = data.error || 'Could not start exam.';
      $('start-exam-btn').disabled = false;
      return;
    }

    state.sessionId = data.sessionId;
    state.exam = data.exam;
    state.questions = data.questions.filter((q) => !q.isBonus);
    state.bonusQuestions = data.questions.filter((q) => q.isBonus);
    state.bonusUnlocked = false;
    state.answers = data.answers || {};
    state.strikeCount = data.strikeCount || 0;
    state.maxStrikes = data.exam.maxStrikes;
    state.remainingSeconds = data.exam.durationMinutes * 60;

    // Move camera stream to exam-video element
    $('exam-video').srcObject = state.proctor.stream;
    state.proctor.videoEl = $('exam-video');
    state.proctor.canvasEl = $('exam-canvas');
    state.proctor.allowLookDown = data.exam.allowLookDown !== false;
    state.proctor.setExamActive(true);

    connectLiveSocket();

    // Initialize lockdown guard & enter fullscreen
    state.lockdown = new LockdownGuard({
      onViolation: (type, detail, severity = 'warning') => reportViolation(type, detail, severity),
      onFullscreenExit: () => {
        if (!state.submitting) {
          $('fullscreen-lock-modal').classList.remove('hidden');
        }
      }
    });
    await state.lockdown.enterFullscreen();
    state.lockdown.start();

    // Switch UI
    $('view-setup').classList.add('hidden');
    $('view-exam').classList.remove('hidden');
    $('runner-title').textContent = `${data.exam.title} (${data.exam.code})`;
    $('runner-student').textContent = `${studentName} • ID: ${studentId}`;

    updateStrikeBadge();
    renderQuestion();
    renderPalette();
    startTimer();
  } catch (err) {
    $('setup-error').textContent = err.message || 'Failed to start exam.';
    $('start-exam-btn').disabled = false;
  }
});

function connectLiveSocket() {
  if (!state.sessionId || state.submitting) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws?role=student&sessionId=${encodeURIComponent(state.sessionId)}`);
  state.ws = ws;

  ws.onopen = () => {
    sendTelemetry('Exam active');
    if (state.frameInterval) clearInterval(state.frameInterval);
    state.frameInterval = setInterval(() => sendTelemetry(), 5000);
  };

  ws.onclose = () => {
    if (state.frameInterval) {
      clearInterval(state.frameInterval);
      state.frameInterval = null;
    }
    if (!state.submitting) {
      setTimeout(connectLiveSocket, 3000);
    }
  };
}

function sendTelemetry(lastAction) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const q = state.questions[state.currentIndex];
  const ans = q ? state.answers[q.id] : null;
  const selected = ans !== undefined ? ans : null;
  const answeredCount = state.questions.filter((item) => {
    const a = state.answers[item.id];
    return typeof a === 'number' || (Array.isArray(a) && a.length > 0);
  }).length;
  const payload = {
    type: 'telemetry',
    currentQuestion: state.currentIndex + 1,
    answeredCount,
    questionPrompt: q ? q.prompt : '',
    questionOptions: q ? q.options : [],
    selectedIndex: selected,
    remainingSeconds: state.remainingSeconds,
    scratchpad: $('scratchpad-input')?.value || '',
    faceStatus: state.lastFaceLabel,
    strikeCount: state.strikeCount
  };
  if (lastAction) payload.lastAction = lastAction;
  state.ws.send(JSON.stringify(payload));
}

$('reenter-fullscreen-btn').addEventListener('click', async () => {
  if (state.lockdown) {
    const ok = await state.lockdown.enterFullscreen();
    if (ok) {
      $('fullscreen-lock-modal').classList.add('hidden');
    }
  }
});

function startTimer() {
  const render = () => {
    const m = Math.floor(state.remainingSeconds / 60);
    const s = state.remainingSeconds % 60;
    $('timer-badge').textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    if (state.remainingSeconds <= 60) {
      $('timer-badge').className = 'badge badge-danger';
    }
  };
  render();
  state.timerInterval = setInterval(() => {
    state.remainingSeconds -= 1;
    render();
    if (state.remainingSeconds <= 0) {
      clearInterval(state.timerInterval);
      submitExam('auto_submit');
    }
  }, 1000);
}

function renderQuestion() {
  const q = state.questions[state.currentIndex];
  if (!q) return;

  $('q-counter').textContent = `${q.isBonus ? 'BONUS • ' : ''}Question ${state.currentIndex + 1} of ${state.questions.length}${q.multiSelect ? ' • Select Multiple' : ''}`;
  $('q-prompt').textContent = q.prompt;
  $('flag-btn').textContent = state.flagged.has(q.id) ? 'Unmark Review' : 'Mark for Review';

  const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
  const container = $('q-options');
  container.innerHTML = '';

  q.options.forEach((optText, idx) => {
    const btn = document.createElement('button');
    const isSelected = q.multiSelect
      ? Array.isArray(state.answers[q.id]) && state.answers[q.id].includes(idx)
      : state.answers[q.id] === idx;
    btn.className = `option-btn ${isSelected ? 'selected' : ''}`;
    btn.innerHTML = `
      <span class="option-letter">${letters[idx] || idx + 1}</span>
      <span>${optText}</span>
    `;
    btn.addEventListener('click', () => selectAnswer(q, idx));
    container.appendChild(btn);
  });

  $('prev-q-btn').disabled = state.currentIndex === 0;
  $('next-q-btn').textContent =
    state.currentIndex === state.questions.length - 1 ? 'Review / Finish' : 'Next Question';
  sendTelemetry(`Viewing Q${state.currentIndex + 1}`);
}

function renderPalette() {
  const grid = $('question-palette');
  grid.innerHTML = '';
  state.questions.forEach((q, idx) => {
    const btn = document.createElement('button');
    const ans = state.answers[q.id];
    const isAnswered = typeof ans === 'number' || (Array.isArray(ans) && ans.length > 0);
    const isFlagged = state.flagged.has(q.id);
    btn.className = 'palette-item';
    if (idx === state.currentIndex) btn.classList.add('active');
    if (isFlagged) btn.classList.add('flagged');
    else if (isAnswered) btn.classList.add('answered');
    btn.textContent = String(idx + 1);
    btn.addEventListener('click', () => {
      state.currentIndex = idx;
      renderQuestion();
      renderPalette();
    });
    grid.appendChild(btn);
  });
}

async function selectAnswer(q, idx) {
  const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
  let valueToSave;
  if (q.multiSelect) {
    const current = Array.isArray(state.answers[q.id]) ? [...state.answers[q.id]] : [];
    const pos = current.indexOf(idx);
    if (pos >= 0) current.splice(pos, 1);
    else current.push(idx);
    current.sort((a, b) => a - b);
    state.answers[q.id] = current;
    valueToSave = current;
    const label = current.map((i) => letters[i] || i + 1).join(', ') || 'None';
    renderQuestion();
    renderPalette();
    sendTelemetry(`Q${state.currentIndex + 1}: Selected [${label}]`);
  } else {
    state.answers[q.id] = idx;
    valueToSave = idx;
    renderQuestion();
    renderPalette();
    sendTelemetry(`Q${state.currentIndex + 1}: Selected Option ${letters[idx] || idx + 1}`);
  }

  try {
    await fetch(`/api/sessions/${state.sessionId}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: q.id, selectedIndex: valueToSave })
    });
  } catch {
    // kept in memory & sent on submit
  }
}

$('flag-btn').addEventListener('click', () => {
  const q = state.questions[state.currentIndex];
  if (!q) return;
  if (state.flagged.has(q.id)) state.flagged.delete(q.id);
  else state.flagged.add(q.id);
  renderQuestion();
  renderPalette();
});

$('prev-q-btn').addEventListener('click', () => {
  if (state.currentIndex > 0) {
    state.currentIndex -= 1;
    renderQuestion();
    renderPalette();
  }
});

function tryFinishOrUnlockBonus() {
  if (!state.bonusUnlocked && state.bonusQuestions.length > 0 && state.remainingSeconds > 0) {
    state.bonusUnlocked = true;
    const firstBonusIdx = state.questions.length;
    state.questions = [...state.questions, ...state.bonusQuestions];
    state.currentIndex = firstBonusIdx;
    renderQuestion();
    renderPalette();
    sendTelemetry(`Unlocked ${state.bonusQuestions.length} Bonus Questions`);
    alert(`Great job finishing early! ${state.bonusQuestions.length} Bonus Challenge Questions have been unlocked for the remaining time.`);
    return;
  }
  const unanswered = state.questions.length - Object.keys(state.answers).length;
  if (confirm(`Submit exam now?${unanswered > 0 ? ` (${unanswered} unanswered)` : ''}`)) {
    submitExam('manual');
  }
}

$('next-q-btn').addEventListener('click', () => {
  if (state.currentIndex < state.questions.length - 1) {
    state.currentIndex += 1;
    renderQuestion();
    renderPalette();
  } else {
    tryFinishOrUnlockBonus();
  }
});

$('scratchpad-input')?.addEventListener('input', () => {
  clearTimeout(state.scratchpadTimer);
  state.scratchpadTimer = setTimeout(() => {
    sendTelemetry(`Typing rough work on Q${state.currentIndex + 1}`);
  }, 250);
});

$('submit-exam-btn').addEventListener('click', () => {
  tryFinishOrUnlockBonus();
});

async function submitExam(reason = 'manual') {
  if (state.submitting || !state.sessionId) return;
  state.submitting = true;
  clearInterval(state.timerInterval);

  if (state.lockdown) state.lockdown.stop();
  if (state.proctor) state.proctor.stop();
  if (state.frameInterval) clearInterval(state.frameInterval);
  if (state.ws) state.ws.close();
  $('fullscreen-lock-modal').classList.add('hidden');

  try {
    const res = await fetch(`/api/sessions/${state.sessionId}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers: state.answers, reason })
    });
    const result = await res.json();

    $('view-exam').classList.add('hidden');
    $('view-result').classList.remove('hidden');

    $('result-heading').textContent =
      result.status === 'auto_submitted' ? 'Exam Auto-Submitted' : 'Exam Submitted Successfully';
    $('result-sub').textContent =
      result.status === 'auto_submitted'
        ? 'Your exam was automatically submitted due to timer expiry or proctoring strike limit.'
        : 'Your answers and proctoring report have been recorded.';
    $('result-score').textContent = `${result.score} / ${result.total}`;
    $('result-strikes').textContent = `Proctoring Strikes Recorded: ${result.strikeCount}`;
  } catch (err) {
    alert('Failed to submit exam: ' + err.message);
    state.submitting = false;
  }
}
