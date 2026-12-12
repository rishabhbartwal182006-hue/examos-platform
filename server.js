const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const db = require('./db');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const TEACHER_PIN = process.env.TEACHER_PIN || '0102';

app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(cors());
app.use(express.json({ limit: '2mb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Serve local MediaPipe Tasks Vision & jsPDF bundles
app.use(
  '/vendor/mediapipe',
  express.static(path.join(__dirname, 'node_modules', '@mediapipe', 'tasks-vision'), {
    maxAge: '7d'
  })
);
app.use(
  '/vendor/jspdf',
  express.static(path.join(__dirname, 'node_modules', 'jspdf', 'dist'), {
    maxAge: '7d'
  })
);
app.use(express.static(path.join(__dirname, 'public')));

const toDbBool = (val) => (db.usePostgres ? Boolean(val) : val ? 1 : 0);

function shuffleArray(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function requireTeacher(req, res, next) {
  const pin = String(req.headers['x-teacher-pin'] || req.query.pin || '');
  if (pin !== TEACHER_PIN) {
    return res.status(401).json({ error: 'Invalid teacher PIN' });
  }
  next();
}

function buildSanitizedQuestions(exam, questionOrder) {
  const rawQuestions = JSON.parse(exam.questions_json);
  const byId = new Map(rawQuestions.map((q) => [q.id, q]));
  return questionOrder
    .map((entry) => {
      const q = byId.get(entry.id);
      if (!q) return null;
      return {
        id: q.id,
        prompt: q.prompt,
        isBonus: Boolean(q.isBonus),
        multiSelect: Array.isArray(q.correctIndices) && q.correctIndices.length > 0,
        options: entry.optionOrder.map((idx) => q.options[idx])
      };
    })
    .filter(Boolean);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function gradeQuestion(q, displayedAns, optOrder) {
  if (!optOrder) {
    return {
      points: 0,
      isCorrect: false,
      isPartial: false,
      selectedOptionText: null,
      correctOptionText: Array.isArray(q.correctIndices)
        ? q.correctIndices.map((i) => q.options[i]).filter(Boolean).join(' | ')
        : (q.options[q.correctIndex] ?? '')
    };
  }

  if (Array.isArray(q.correctIndices) && q.correctIndices.length > 0) {
    const expected = [...new Set(q.correctIndices)].sort((a, b) => a - b);
    const expectedSet = new Set(expected);
    const chosenOrig = Array.isArray(displayedAns)
      ? [...new Set(displayedAns.map((i) => optOrder[i]).filter((x) => x !== undefined))].sort((a, b) => a - b)
      : [];

    const selectedOptionText =
      chosenOrig.length > 0 ? chosenOrig.map((i) => q.options[i]).filter(Boolean).join(' | ') : null;
    const correctOptionText = expected.map((i) => q.options[i]).filter(Boolean).join(' | ');

    const hasWrong = chosenOrig.some((idx) => !expectedSet.has(idx));
    let points = 0;
    if (!hasWrong && chosenOrig.length > 0) {
      points = round2(chosenOrig.length / expected.length);
    }
    return {
      points,
      isCorrect: points === 1,
      isPartial: points > 0 && points < 1,
      selectedOptionText,
      correctOptionText
    };
  }

  const originalSelectedIdx = typeof displayedAns === 'number' ? optOrder[displayedAns] : null;
  const selectedOptionText =
    originalSelectedIdx !== null && q.options[originalSelectedIdx] !== undefined
      ? q.options[originalSelectedIdx]
      : null;
  const correctOptionText = q.options[q.correctIndex] ?? '';
  const isCorrect = originalSelectedIdx === q.correctIndex;

  return {
    points: isCorrect ? 1 : 0,
    isCorrect,
    isPartial: false,
    selectedOptionText,
    correctOptionText
  };
}

app.get('/api/health', async (_req, res) => {
  try {
    await db.get('SELECT 1 AS ok');
    res.json({ ok: true, db: db.usePostgres ? 'postgres' : 'sqlite', time: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Student: lookup exam info by code
app.get('/api/exams/:code', async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const exam = await db.get('SELECT * FROM exams WHERE UPPER(code) = ?', [code]);
  if (!exam) {
    return res.status(404).json({ error: 'Exam code not found' });
  }
  const questions = JSON.parse(exam.questions_json);
  res.json({
    id: exam.id,
    title: exam.title,
    code: exam.code,
    durationMinutes: exam.duration_minutes,
    maxStrikes: exam.max_strikes,
    requireSeb: Boolean(exam.require_seb),
    allowLookDown: exam.allow_look_down === undefined ? true : Boolean(exam.allow_look_down),
    questionCount: questions.length
  });
});

// Student: start or resume exam session
app.post('/api/sessions/start', async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const studentId = String(req.body.studentId || '').trim();
  const studentName = String(req.body.studentName || '').trim();

  if (!code || !studentId || !studentName) {
    return res.status(400).json({ error: 'Exam code, student ID, and student name are required' });
  }

  const exam = await db.get('SELECT * FROM exams WHERE UPPER(code) = ?', [code]);
  if (!exam) {
    return res.status(404).json({ error: 'Exam code not found' });
  }

  const ua = String(req.headers['user-agent'] || '');
  if (exam.require_seb && !ua.includes('SEB')) {
    return res.status(403).json({
      error: 'Safe Exam Browser (SEB) is required for this exam. Please open the .seb config file provided by your teacher.',
      requireSeb: true
    });
  }

  const existing = await db.get(
    'SELECT * FROM sessions WHERE exam_id = ? AND LOWER(student_id) = LOWER(?)',
    [exam.id, studentId]
  );

  if (existing) {
    if (existing.status !== 'in_progress') {
      return res.status(409).json({
        error: `You have already completed this exam (${existing.status}). Score: ${existing.score}/${existing.total}`
      });
    }
    const order = JSON.parse(existing.question_order_json);
    const answers = JSON.parse(existing.answers_json);
    return res.json({
      sessionId: existing.id,
      exam: {
        id: exam.id,
        title: exam.title,
        code: exam.code,
        durationMinutes: exam.duration_minutes,
        maxStrikes: exam.max_strikes,
        allowLookDown: exam.allow_look_down === undefined ? true : Boolean(exam.allow_look_down)
      },
      startedAt: existing.started_at,
      strikeCount: existing.strike_count,
      answers,
      questions: buildSanitizedQuestions(exam, order)
    });
  }

  const rawQuestions = JSON.parse(exam.questions_json);
  const mainQuestions = rawQuestions.filter((q) => !q.isBonus);
  const bonusQuestions = rawQuestions.filter((q) => q.isBonus);
  const orderedMain = exam.shuffle_questions ? shuffleArray(mainQuestions) : mainQuestions;
  const orderedBonus = exam.shuffle_questions ? shuffleArray(bonusQuestions) : bonusQuestions;
  const orderedQuestions = [...orderedMain, ...orderedBonus];
  const questionOrder = orderedQuestions.map((q) => {
    const indices = q.options.map((_, idx) => idx);
    return {
      id: q.id,
      optionOrder: exam.shuffle_options ? shuffleArray(indices) : indices
    };
  });

  const mainTotal = mainQuestions.length > 0 ? mainQuestions.length : rawQuestions.length;
  const sessionId = crypto.randomUUID();
  await db.run(
    `INSERT INTO sessions (id, exam_id, student_id, student_name, question_order_json, total, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [sessionId, exam.id, studentId, studentName, JSON.stringify(questionOrder), mainTotal, ua]
  );

  const created = await db.get('SELECT started_at FROM sessions WHERE id = ?', [sessionId]);

  res.json({
    sessionId,
    exam: {
      id: exam.id,
      title: exam.title,
      code: exam.code,
      durationMinutes: exam.duration_minutes,
      maxStrikes: exam.max_strikes,
      allowLookDown: exam.allow_look_down === undefined ? true : Boolean(exam.allow_look_down)
    },
    startedAt: created.started_at,
    strikeCount: 0,
    answers: {},
    questions: buildSanitizedQuestions(exam, questionOrder)
  });
});

// Student: save answer
app.post('/api/sessions/:id/answer', async (req, res) => {
  const session = await db.get('SELECT * FROM sessions WHERE id = ?', [req.params.id]);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  if (session.status !== 'in_progress') {
    return res.status(409).json({ error: 'Exam already submitted' });
  }

  const { questionId, selectedIndex } = req.body;
  const validSingle = typeof selectedIndex === 'number';
  const validMulti = Array.isArray(selectedIndex) && selectedIndex.every((x) => typeof x === 'number');
  if (!questionId || (!validSingle && !validMulti)) {
    return res.status(400).json({ error: 'Invalid answer payload' });
  }

  const answers = JSON.parse(session.answers_json);
  answers[questionId] = selectedIndex;
  await db.run('UPDATE sessions SET answers_json = ? WHERE id = ?', [JSON.stringify(answers), session.id]);

  res.json({ ok: true });
});

// Student: log proctoring/lockdown violation
app.post('/api/sessions/:id/violation', async (req, res) => {
  const session = await db.get('SELECT * FROM sessions WHERE id = ?', [req.params.id]);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  if (session.status !== 'in_progress') {
    return res.json({ strikeCount: session.strike_count, maxStrikes: 0, shouldAutoSubmit: false });
  }

  const exam = await db.get('SELECT max_strikes FROM exams WHERE id = ?', [session.exam_id]);
  const type = String(req.body.type || 'unknown').slice(0, 64);
  const severity = req.body.severity === 'info' ? 'info' : 'warning';
  const detail = String(req.body.detail || '').slice(0, 300);

  await db.run(
    'INSERT INTO violations (session_id, type, severity, detail) VALUES (?, ?, ?, ?)',
    [session.id, type, severity, detail]
  );

  let strikeCount = session.strike_count;
  if (severity === 'warning') {
    strikeCount += 1;
    await db.run('UPDATE sessions SET strike_count = ? WHERE id = ?', [strikeCount, session.id]);
  }

  const maxStrikes = exam ? exam.max_strikes : 3;
  res.json({
    strikeCount,
    maxStrikes,
    shouldAutoSubmit: strikeCount >= maxStrikes
  });
});

// Student: submit & grade exam
app.post('/api/sessions/:id/submit', async (req, res) => {
  const session = await db.get('SELECT * FROM sessions WHERE id = ?', [req.params.id]);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  if (session.status !== 'in_progress') {
    return res.json({
      status: session.status,
      score: session.score,
      total: session.total,
      strikeCount: session.strike_count
    });
  }

  const exam = await db.get('SELECT * FROM exams WHERE id = ?', [session.exam_id]);
  const rawQuestions = JSON.parse(exam.questions_json);
  const questionOrder = JSON.parse(session.question_order_json);
  const answers = req.body.answers && typeof req.body.answers === 'object'
    ? req.body.answers
    : JSON.parse(session.answers_json);

  const byId = new Map(rawQuestions.map((q) => [q.id, q]));
  const orderById = new Map(questionOrder.map((o) => [o.id, o.optionOrder]));

  let mainScore = 0;
  let mainTotal = 0;
  let bonusScore = 0;
  let bonusTotal = 0;
  let bonusAttempted = false;

  for (const [qId, q] of byId.entries()) {
    const res = gradeQuestion(q, answers[qId], orderById.get(qId));
    if (q.isBonus) {
      bonusTotal += 1;
      bonusScore = round2(bonusScore + res.points);
      if (res.selectedOptionText !== null) bonusAttempted = true;
    } else {
      mainTotal += 1;
      mainScore = round2(mainScore + res.points);
    }
  }

  const overallScore = bonusAttempted ? round2(mainScore + bonusScore) : mainScore;
  const overallTotal = bonusAttempted ? mainTotal + bonusTotal : (mainTotal || rawQuestions.length);

  const status = req.body.reason === 'auto_submit' ? 'auto_submitted' : 'submitted';
  await db.run(
    `UPDATE sessions
     SET status = ?, submitted_at = CURRENT_TIMESTAMP, answers_json = ?, score = ?, total = ?
     WHERE id = ?`,
    [status, JSON.stringify(answers), overallScore, overallTotal, session.id]
  );

  res.json({
    status,
    score: overallScore,
    total: overallTotal,
    mainScore,
    mainTotal,
    bonusScore,
    bonusTotal,
    strikeCount: session.strike_count
  });
});

// Teacher Admin API
app.post('/api/admin/login', (req, res) => {
  const pin = String(req.body.pin || '');
  if (pin !== TEACHER_PIN) {
    return res.status(401).json({ error: 'Incorrect Teacher PIN' });
  }
  res.json({ ok: true });
});

app.get('/api/admin/exams', requireTeacher, async (_req, res) => {
  const exams = await db.query('SELECT * FROM exams ORDER BY id DESC');
  res.json(
    exams.map((e) => ({
      id: e.id,
      title: e.title,
      code: e.code,
      durationMinutes: e.duration_minutes,
      maxStrikes: e.max_strikes,
      requireSeb: Boolean(e.require_seb),
      shuffleQuestions: Boolean(e.shuffle_questions),
      shuffleOptions: Boolean(e.shuffle_options),
      allowLookDown: e.allow_look_down === undefined ? true : Boolean(e.allow_look_down),
      questions: JSON.parse(e.questions_json),
      createdAt: e.created_at
    }))
  );
});

app.post('/api/admin/exams', requireTeacher, async (req, res) => {
  const {
    id,
    title,
    code,
    durationMinutes = 30,
    maxStrikes = 3,
    requireSeb = false,
    shuffleQuestions = true,
    shuffleOptions = true,
    allowLookDown = true,
    questions
  } = req.body;

  if (!title || !code || !Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ error: 'Title, code, and at least one MCQ question are required' });
  }

  const normalizedCode = String(code).trim().toUpperCase();
  const normalizedQuestions = questions.map((q, idx) => {
    const item = {
      id: q.id || `q${idx + 1}`,
      prompt: String(q.prompt || '').trim(),
      options: Array.isArray(q.options) ? q.options.map((o) => String(o)) : []
    };
    if (q.isBonus) item.isBonus = true;
    if (Array.isArray(q.correctIndices) && q.correctIndices.length > 0) {
      item.correctIndices = q.correctIndices.map(Number);
    } else {
      item.correctIndex = Number(q.correctIndex ?? 0);
    }
    return item;
  });

  if (id) {
    try {
      await db.run(
        `UPDATE exams
         SET title = ?, code = ?, duration_minutes = ?, max_strikes = ?, require_seb = ?,
             shuffle_questions = ?, shuffle_options = ?, allow_look_down = ?, questions_json = ?
         WHERE id = ?`,
        [
          title,
          normalizedCode,
          Number(durationMinutes),
          Number(maxStrikes),
          toDbBool(requireSeb),
          toDbBool(shuffleQuestions),
          toDbBool(shuffleOptions),
          toDbBool(allowLookDown),
          JSON.stringify(normalizedQuestions),
          Number(id)
        ]
      );
      return res.json({ ok: true, id: Number(id) });
    } catch (err) {
      if (err.code === '23505' || /unique|duplicate key/i.test(err.message)) {
        return res.status(409).json({
          error: `Exam code "${normalizedCode}" already exists. Choose a different code.`
        });
      }
      return res.status(400).json({ error: err.message });
    }
  }

  try {
    const result = await db.run(
      `INSERT INTO exams (title, code, duration_minutes, max_strikes, require_seb, shuffle_questions, shuffle_options, allow_look_down, questions_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
      [
        title,
        normalizedCode,
        Number(durationMinutes),
        Number(maxStrikes),
        toDbBool(requireSeb),
        toDbBool(shuffleQuestions),
        toDbBool(shuffleOptions),
        toDbBool(allowLookDown),
        JSON.stringify(normalizedQuestions)
      ]
    );
    const newId = result.rows?.[0]?.id ?? result.lastInsertRowid;
    res.json({ ok: true, id: Number(newId) });
  } catch (err) {
    if (err.code === '23505' || /unique|duplicate key/i.test(err.message)) {
      return res.status(409).json({
        error: `Exam code "${normalizedCode}" already exists. Select it from the Exam dropdown to edit it, or use a different code.`
      });
    }
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/admin/exams/:id/sessions', requireTeacher, async (req, res) => {
  const sessions = await db.query(
    `SELECT id, student_id, student_name, started_at, submitted_at, status, score, total, strike_count, user_agent
     FROM sessions
     WHERE exam_id = ?
     ORDER BY started_at DESC`,
    [Number(req.params.id)]
  );
  res.json(sessions);
});

app.get('/api/admin/sessions/:id/violations', requireTeacher, async (req, res) => {
  const violations = await db.query(
    'SELECT id, type, severity, detail, timestamp FROM violations WHERE session_id = ? ORDER BY id ASC',
    [req.params.id]
  );
  res.json(violations);
});

app.get('/api/admin/sessions/:id/report', requireTeacher, async (req, res) => {
  const session = await db.get('SELECT * FROM sessions WHERE id = ?', [req.params.id]);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const exam = await db.get('SELECT * FROM exams WHERE id = ?', [session.exam_id]);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });

  const rawQuestions = JSON.parse(exam.questions_json);
  const questionOrder = JSON.parse(session.question_order_json);
  const answers = JSON.parse(session.answers_json || '{}');
  const orderById = new Map(questionOrder.map((o) => [o.id, o.optionOrder]));

  let mainScore = 0;
  let mainTotal = 0;
  let bonusScore = 0;
  let bonusTotal = 0;
  let bonusAttempted = false;

  const breakdown = rawQuestions.map((q, idx) => {
    const graded = gradeQuestion(q, answers[q.id], orderById.get(q.id));
    if (q.isBonus) {
      bonusTotal += 1;
      bonusScore = round2(bonusScore + graded.points);
      if (graded.selectedOptionText !== null) bonusAttempted = true;
    } else {
      mainTotal += 1;
      mainScore = round2(mainScore + graded.points);
    }
    return {
      number: idx + 1,
      id: q.id,
      isBonus: Boolean(q.isBonus),
      prompt: q.prompt,
      selectedOptionText: graded.selectedOptionText,
      correctOptionText: graded.correctOptionText,
      isCorrect: graded.isCorrect,
      isPartial: graded.isPartial,
      points: graded.points
    };
  });

  const overallScore = bonusAttempted ? round2(mainScore + bonusScore) : mainScore;
  const overallTotal = bonusAttempted ? mainTotal + bonusTotal : (mainTotal || session.total);

  const violations = await db.query(
    'SELECT type, severity, detail, timestamp FROM violations WHERE session_id = ? ORDER BY id ASC',
    [session.id]
  );

  res.json({
    exam: {
      title: exam.title,
      code: exam.code,
      maxStrikes: exam.max_strikes
    },
    session: {
      id: session.id,
      studentId: session.student_id,
      studentName: session.student_name,
      status: session.status,
      score: overallScore,
      total: overallTotal,
      mainScore,
      mainTotal,
      bonusScore,
      bonusTotal,
      bonusAttempted,
      strikeCount: session.strike_count,
      startedAt: session.started_at,
      submittedAt: session.submitted_at
    },
    breakdown,
    violations
  });
});

app.get('/api/admin/exams/:id/export.csv', requireTeacher, async (req, res) => {
  const exam = await db.get('SELECT code FROM exams WHERE id = ?', [Number(req.params.id)]);
  if (!exam) return res.status(404).send('Exam not found');

  const sessions = await db.query(
    `SELECT student_id, student_name, status, score, total, strike_count, started_at, submitted_at
     FROM sessions
     WHERE exam_id = ?
     ORDER BY started_at ASC`,
    [Number(req.params.id)]
  );

  const header = 'Student ID,Student Name,Status,Score,Total,Strikes,Started At,Submitted At\n';
  const rows = sessions
    .map((s) =>
      [
        s.student_id,
        `"${String(s.student_name).replace(/"/g, '""')}"`,
        s.status,
        s.score ?? '',
        s.total,
        s.strike_count,
        s.started_at,
        s.submitted_at ?? ''
      ].join(',')
    )
    .join('\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${exam.code}-results.csv"`);
  res.send(header + rows);
});

// Generate Safe Exam Browser (.seb) XML plist config locked to this exam
app.get('/api/admin/exams/:id/config.seb', requireTeacher, async (req, res) => {
  const exam = await db.get('SELECT code, title FROM exams WHERE id = ?', [Number(req.params.id)]);
  if (!exam) return res.status(404).send('Exam not found');

  const host = req.headers.host || `localhost:${PORT}`;
  const protocol = req.protocol || 'http';
  const startUrl = `${protocol}://${host}/?code=${encodeURIComponent(exam.code)}`;

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>startURL</key>
  <string>${startUrl}</string>
  <key>sendBrowserExamKey</key>
  <true/>
  <key>allowQuit</key>
  <false/>
  <key>ignoreExitKeys</key>
  <true/>
  <key>allowSwitchToApplications</key>
  <false/>
  <key>allowFlashFullscreen</key>
  <false/>
  <key>enableBrowserWindowToolbar</key>
  <false/>
  <key>hideBrowserWindowToolbar</key>
  <true/>
  <key>showTaskBar</key>
  <false/>
  <key>enableRightClick</key>
  <false/>
  <key>allowSpellCheck</key>
  <false/>
  <key>allowDictionaryLookup</key>
  <false/>
  <key>enablePrintScreen</key>
  <false/>
  <key>allowDeveloperTools</key>
  <false/>
  <key>browserMediaCaptureCamera</key>
  <true/>
  <key>browserMediaCaptureMicrophone</key>
  <false/>
  <key>urlFilterEnable</key>
  <true/>
  <key>urlFilterRules</key>
  <array>
    <dict>
      <key>action</key>
      <integer>1</integer>
      <key>active</key>
      <true/>
      <key>expression</key>
      <string>${protocol}://${host}/*</string>
      <key>regex</key>
      <false/>
    </dict>
  </array>
</dict>
</plist>`;

  res.setHeader('Content-Type', 'application/seb');
  res.setHeader('Content-Disposition', `attachment; filename="${exam.code}.seb"`);
  res.send(plist);
});

// Live Classroom Monitoring WebSocket Relay
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 512 * 1024 });

const liveStudents = new Map(); // sessionId -> state object
const teacherSockets = new Set(); // { ws, examId }

function broadcastToTeachers(examId, payload) {
  const raw = JSON.stringify(payload);
  for (const client of teacherSockets) {
    if (client.readyState === 1 && (!client.examId || Number(client.examId) === Number(examId))) {
      client.send(raw);
    }
  }
}

wss.on('connection', async (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const role = url.searchParams.get('role');

  if (role === 'teacher') {
    const pin = url.searchParams.get('pin') || '';
    if (pin !== TEACHER_PIN) {
      ws.close(1008, 'Invalid PIN');
      return;
    }
    ws.examId = url.searchParams.get('examId') ? Number(url.searchParams.get('examId')) : null;
    teacherSockets.add(ws);

    // Send current live snapshot
    const snapshot = [];
    for (const s of liveStudents.values()) {
      if (!ws.examId || Number(s.examId) === Number(ws.examId)) {
        snapshot.push(s);
      }
    }
    ws.send(JSON.stringify({ type: 'snapshot', students: snapshot }));

    ws.on('message', (buf) => {
      try {
        const msg = JSON.parse(buf.toString());
        if (msg.type === 'subscribe') {
          ws.examId = msg.examId ? Number(msg.examId) : null;
          const list = [];
          for (const s of liveStudents.values()) {
            if (!ws.examId || Number(s.examId) === Number(ws.examId)) list.push(s);
          }
          ws.send(JSON.stringify({ type: 'snapshot', students: list }));
        }
      } catch {
        // ignore
      }
    });

    ws.on('close', () => {
      teacherSockets.delete(ws);
    });
    return;
  }

  if (role === 'student') {
    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId) {
      ws.close(1008, 'Missing sessionId');
      return;
    }
    const session = await db.get('SELECT id, exam_id, student_id, student_name, total, strike_count FROM sessions WHERE id = ?', [sessionId]);
    if (!session) {
      ws.close(1008, 'Session not found');
      return;
    }

    const entry = {
      sessionId: session.id,
      examId: session.exam_id,
      studentId: session.student_id,
      studentName: session.student_name,
      currentQuestion: 1,
      totalQuestions: session.total,
      answeredCount: 0,
      questionPrompt: '',
      questionOptions: [],
      selectedIndex: null,
      remainingSeconds: null,
      lastAction: 'Joined exam',
      scratchpad: '',
      faceStatus: 'Face verified',
      strikeCount: session.strike_count,
      online: true,
      updatedAt: new Date().toISOString()
    };
    liveStudents.set(session.id, entry);
    broadcastToTeachers(session.exam_id, { type: 'student_update', student: entry });

    ws.on('message', (buf) => {
      try {
        const msg = JSON.parse(buf.toString());
        const current = liveStudents.get(session.id);
        if (!current) return;

        if (msg.type === 'telemetry') {
          if (typeof msg.currentQuestion === 'number') current.currentQuestion = msg.currentQuestion;
          if (typeof msg.answeredCount === 'number') current.answeredCount = msg.answeredCount;
          if (typeof msg.questionPrompt === 'string') current.questionPrompt = msg.questionPrompt.slice(0, 600);
          if (Array.isArray(msg.questionOptions)) {
            current.questionOptions = msg.questionOptions.slice(0, 6).map((o) => String(o).slice(0, 200));
          }
          if (msg.selectedIndex === null || typeof msg.selectedIndex === 'number' || Array.isArray(msg.selectedIndex)) {
            current.selectedIndex = msg.selectedIndex;
          }
          if (typeof msg.remainingSeconds === 'number') current.remainingSeconds = msg.remainingSeconds;
          if (typeof msg.lastAction === 'string') current.lastAction = msg.lastAction.slice(0, 120);
          if (typeof msg.scratchpad === 'string') current.scratchpad = msg.scratchpad.slice(0, 1200);
          if (typeof msg.faceStatus === 'string') current.faceStatus = msg.faceStatus.slice(0, 60);
          if (typeof msg.strikeCount === 'number') current.strikeCount = msg.strikeCount;
          current.online = true;
          current.updatedAt = new Date().toISOString();
          broadcastToTeachers(current.examId, { type: 'student_update', student: current });
        }
      } catch {
        // ignore malformed packet
      }
    });

    ws.on('close', () => {
      const current = liveStudents.get(session.id);
      if (current) {
        current.online = false;
        current.lastAction = 'Disconnected / Submitted';
        current.updatedAt = new Date().toISOString();
        broadcastToTeachers(current.examId, { type: 'student_update', student: current });
      }
    });
    return;
  }

  ws.close(1008, 'Unknown role');
});

// Global error handler
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

db.init()
  .then(() => {
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`ExamOS running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
