import { FaceLandmarker, FilesetResolver } from '/vendor/mediapipe/vision_bundle.mjs';

/**
 * Upgraded 3D Face Landmarker Proctoring Engine
 * Tracks 478 3D landmarks, head pose (yaw/pitch/roll), eye gaze, and multiple faces.
 * Runs 100% locally in the browser.
 */
export class WebcamProctor {
  constructor({ videoEl, canvasEl, allowLookDown = true, onStatus, onViolation }) {
    this.videoEl = videoEl;
    this.canvasEl = canvasEl;
    this.allowLookDown = allowLookDown;
    this.onStatus = onStatus;
    this.onViolation = onViolation;

    this.landmarker = null;
    this.stream = null;
    this.timer = null;
    this.running = false;
    this.proctoringActive = false;

    this.noFaceStreak = 0;
    this.multiFaceStreak = 0;
    this.poseStreak = 0;
    this.gazeStreak = 0;
    this.lastViolationAt = {};

    // Auto-calibration baseline for neutral head angle
    this.calibrationSamples = [];
    this.baseline = { yaw: 0, pitch: 0, calibrated: false };
  }

  async initCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Webcam API is not supported in this browser.');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      audio: false
    });
    this.videoEl.srcObject = this.stream;
    await new Promise((resolve) => {
      this.videoEl.onloadedmetadata = () => {
        this.videoEl.play().then(resolve).catch(resolve);
      };
    });
  }

  async initDetector() {
    if (this.landmarker) return;
    const vision = await FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm');
    this.landmarker = await FaceLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: '/models/face_landmarker.task',
        delegate: 'GPU'
      },
      runningMode: 'VIDEO',
      numFaces: 3,
      minFaceDetectionConfidence: 0.55,
      minFacePresenceConfidence: 0.55,
      minTrackingConfidence: 0.55,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true
    });
  }

  startPreviewLoop() {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => this.tick(), 250);
  }

  setExamActive(active) {
    this.proctoringActive = active;
    this.noFaceStreak = 0;
    this.multiFaceStreak = 0;
    this.poseStreak = 0;
    this.gazeStreak = 0;
  }

  canTrigger(type, cooldownMs = 9000) {
    const now = Date.now();
    const last = this.lastViolationAt[type] || 0;
    if (now - last < cooldownMs) return false;
    this.lastViolationAt[type] = now;
    return true;
  }

  extractEulerAngles(matrixData) {
    // 4x4 column-major or row-major rotation matrix -> extract yaw & pitch in degrees
    const m = matrixData;
    const sy = Math.sqrt(m[0] * m[0] + m[4] * m[4]);
    const singular = sy < 1e-6;
    let pitch, yaw;
    if (!singular) {
      pitch = Math.atan2(m[9], m[10]) * (180 / Math.PI);
      yaw = Math.atan2(-m[8], sy) * (180 / Math.PI);
    } else {
      pitch = Math.atan2(-m[6], m[5]) * (180 / Math.PI);
      yaw = Math.atan2(-m[8], sy) * (180 / Math.PI);
    }
    return { yaw, pitch };
  }

  getBlendshapeScore(blendshapes, name) {
    const cat = blendshapes?.categories?.find((c) => c.categoryName === name);
    return cat ? cat.score : 0;
  }

  tick() {
    if (!this.running || !this.landmarker || this.videoEl.readyState < 2) return;

    const nowMs = performance.now();
    const result = this.landmarker.detectForVideo(this.videoEl, nowMs);
    const faces = result.faceLandmarks || [];

    this.drawOverlay(faces);

    if (faces.length === 0) {
      this.noFaceStreak += 1;
      this.multiFaceStreak = 0;
      this.poseStreak = 0;
      this.gazeStreak = 0;
      this.onStatus({ ok: false, state: 'no_face', label: 'No face visible' });

      if (this.proctoringActive && this.noFaceStreak >= 8 && this.canTrigger('no_face', 9000)) {
        this.noFaceStreak = 0;
        this.onViolation('no_face', 'No face detected in camera frame');
      }
      return;
    }

    if (faces.length > 1) {
      this.multiFaceStreak += 1;
      this.noFaceStreak = 0;
      this.poseStreak = 0;
      this.gazeStreak = 0;
      this.onStatus({ ok: false, state: 'multi_face', label: `${faces.length} faces detected` });

      if (this.proctoringActive && this.multiFaceStreak >= 4 && this.canTrigger('multiple_faces', 9000)) {
        this.multiFaceStreak = 0;
        this.onViolation('multiple_faces', `Multiple faces (${faces.length}) detected in frame`);
      }
      return;
    }

    this.noFaceStreak = 0;
    this.multiFaceStreak = 0;

    // 3D Head Pose check
    const matrix = result.facialTransformationMatrixes?.[0]?.data;
    let headWarning = null;
    let solvingOnPaper = false;
    if (matrix) {
      const { yaw, pitch } = this.extractEulerAngles(matrix);

      // Calibrate neutral pose during first 8 clean frames
      if (!this.baseline.calibrated) {
        this.calibrationSamples.push({ yaw, pitch });
        if (this.calibrationSamples.length >= 8) {
          const avgYaw = this.calibrationSamples.reduce((s, x) => s + x.yaw, 0) / this.calibrationSamples.length;
          const avgPitch = this.calibrationSamples.reduce((s, x) => s + x.pitch, 0) / this.calibrationSamples.length;
          this.baseline = { yaw: avgYaw, pitch: avgPitch, calibrated: true };
        }
      } else {
        const dYaw = yaw - this.baseline.yaw;
        const dPitch = pitch - this.baseline.pitch;
        if (Math.abs(dYaw) > 20) {
          headWarning = dYaw > 0 ? 'Head turned right' : 'Head turned left';
        } else if (dPitch < -16) {
          if (this.allowLookDown) {
            solvingOnPaper = true;
          } else {
            headWarning = 'Looking down (possible phone/notes)';
          }
        } else if (dPitch > 20) {
          headWarning = 'Looking up/away';
        }
      }
    }

    if (headWarning) {
      this.poseStreak += 1;
      this.onStatus({ ok: false, state: 'looking_away', label: headWarning });
      if (this.proctoringActive && this.poseStreak >= 7 && this.canTrigger('looking_away', 10000)) {
        this.poseStreak = 0;
        this.onViolation('looking_away', headWarning);
      }
      return;
    }
    this.poseStreak = 0;

    if (solvingOnPaper) {
      this.gazeStreak = 0;
      this.onStatus({ ok: true, state: 'solving_paper', label: 'Solving on paper' });
      return;
    }

    // Eye Gaze check via blendshapes
    const bs = result.faceBlendshapes?.[0];
    if (bs) {
      const lookLeft = Math.max(
        this.getBlendshapeScore(bs, 'eyeLookOutLeft'),
        this.getBlendshapeScore(bs, 'eyeLookInRight')
      );
      const lookRight = Math.max(
        this.getBlendshapeScore(bs, 'eyeLookInLeft'),
        this.getBlendshapeScore(bs, 'eyeLookOutRight')
      );
      const lookDown = Math.max(
        this.getBlendshapeScore(bs, 'eyeLookDownLeft'),
        this.getBlendshapeScore(bs, 'eyeLookDownRight')
      );

      if (lookLeft > 0.62 || lookRight > 0.62 || (!this.allowLookDown && lookDown > 0.68)) {
        this.gazeStreak += 1;
        this.onStatus({ ok: false, state: 'gaze_away', label: 'Eyes off screen' });
        if (this.proctoringActive && this.gazeStreak >= 9 && this.canTrigger('gaze_away', 11000)) {
          this.gazeStreak = 0;
          this.onViolation('gaze_away', 'Sustained eye gaze away from screen');
        }
        return;
      }
    }
    this.gazeStreak = 0;

    this.onStatus({
      ok: true,
      state: 'ok',
      label: this.baseline.calibrated ? 'Face verified' : 'Calibrating...'
    });
  }

  drawOverlay(faces) {
    if (!this.canvasEl) return;
    const w = this.videoEl.videoWidth || 320;
    const h = this.videoEl.videoHeight || 240;
    if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
      this.canvasEl.width = w;
      this.canvasEl.height = h;
    }
    const ctx = this.canvasEl.getContext('2d');
    ctx.clearRect(0, 0, w, h);

    for (const landmarks of faces) {
      let minX = 1, minY = 1, maxX = 0, maxY = 0;
      for (const pt of landmarks) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      const x = minX * w;
      const y = minY * h;
      const bw = (maxX - minX) * w;
      const bh = (maxY - minY) * h;

      ctx.strokeStyle = faces.length === 1 ? '#16a34a' : '#dc2626';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, bw, bh);
    }
  }

  stop() {
    this.running = false;
    this.proctoringActive = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
  }
}
