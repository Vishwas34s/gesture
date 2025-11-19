// gesture_app.js
// Gesture engine for the hosted iframe. Reads settings from query string.
(function () {
  // parse settings from query string
  const params = new URLSearchParams(location.search);
  const SETTINGS = {
    sensitivity: Number(params.get('sensitivity') || 900),
    twoHold: Number(params.get('twoHold') || 120),
    lostTimeout: Number(params.get('lostTimeout') || 400),
    invert: params.get('invert') === '1'
  };

  // DOM references
  const statusEl = document.getElementById('status');
  const stopBtn = document.getElementById('stopBtn');
  const preview = document.getElementById('preview');
  const video = document.getElementById('webcam');
  const overlay = document.getElementById('overlay');
  const ctx = overlay.getContext('2d');
  const dot1 = document.getElementById('dot1');
  const dot2 = document.getElementById('dot2');

  function setStatus(s) { statusEl.textContent = s; }

  // utility
  function now() { return performance.now(); }
  function dist(a, b) { const dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); }

  // fingertip dot helpers (position relative to top page via window.top)
  function showDot(el, xPx, yPx) {
    // we position inside iframe — since iframe is full-screen, coords match top coordinates.
    el.style.left = xPx + 'px';
    el.style.top = yPx + 'px';
    el.style.display = 'block';
  }
  function hideDots() { dot1.style.display = 'none'; dot2.style.display = 'none'; }

  // finger helpers
  const TIP = { thumb: 4, index: 8, middle: 12, ring: 16, pinky: 20 };
  const PIP = { index: 6, middle: 10, ring: 14, pinky: 18 };

  function isFingerExtended(landmarks, tipIdx, pipIdx) {
    return (landmarks[pipIdx].y - landmarks[tipIdx].y) > 0.035;
  }
  function isTwoFinger(landmarks) {
    const i = isFingerExtended(landmarks, TIP.index, PIP.index);
    const m = isFingerExtended(landmarks, TIP.middle, PIP.middle);
    const r = isFingerExtended(landmarks, TIP.ring, PIP.ring);
    const p = isFingerExtended(landmarks, TIP.pinky, PIP.pinky);
    return i && m && !r && !p;
  }
  function isFist(landmarks, handSize, threshold) {
    const wrist = landmarks[0];
    const tips = [TIP.thumb, TIP.index, TIP.middle, TIP.ring, TIP.pinky];
    let countFar = 0;
    for (const t of tips) {
      const d = dist(landmarks[t], wrist) / Math.max(handSize, 0.001);
      if (d > threshold) countFar++;
    }
    return countFar <= 2;
  }
  function computeHandSize(landmarks) {
    return dist(landmarks[5], landmarks[17]) || 0.001;
  }

  // smoothing
  function smooth(prev, cur, alpha) {
    if (!prev) return { x: cur.x, y: cur.y };
    return { x: alpha * prev.x + (1 - alpha) * cur.x, y: alpha * prev.y + (1 - alpha) * cur.y };
  }

  // map normalized point to viewport coordinates (mirror x for natural movement)
  function normalizedToViewport(pt) {
    const x = (1 - pt.x) * window.innerWidth;
    const y = pt.y * window.innerHeight;
    return { x, y };
  }

  // state for two-finger tracking
  let twoLock = false;
  let twoLockStart = 0;
  let twoPrev = null;
  let twoSmoothed = null;
  let twoLastSeen = 0;
  const SMOOTH_ALPHA = 0.7;
  const waveBuffer = [];
  const NAV_COOLDOWN = 700;
  let lastNavTime = 0;
  // fist fallback state
  let fistEngaged = false, fistStart = 0, fistPrevY = null;

  // debug overlay draw
  function drawDebug(landmarks) {
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    if (!landmarks) return;
    if (window.drawConnectors) {
      drawConnectors(ctx, landmarks, HAND_CONNECTIONS, { lineWidth: 2, color: '#0ea5e9' });
      drawLandmarks(ctx, landmarks, { lineWidth: 1, color: '#ef4444' });
    } else {
      ctx.fillStyle = '#0ea5e9';
      landmarks.forEach(l => ctx.fillRect(l.x * overlay.width - 3, l.y * overlay.height - 3, 6, 6));
    }
  }

  // main onResults
  function onResults(results) {
    // preview canvas sizing
    if (overlay.width !== video.clientWidth) overlay.width = video.clientWidth;
    if (overlay.height !== video.clientHeight) overlay.height = video.clientHeight;

    if (!results.multiHandLandmarks || results.multiHandLandmarks.length === 0) {
      if (twoLock) {
        if (now() - twoLastSeen > SETTINGS.lostTimeout) {
          twoLock = false; twoPrev = null; twoSmoothed = null; waveBuffer.length = 0; hideDots(); setStatus('tracking released (lost)');
        } else {
          setStatus('briefly occluded — holding lock');
        }
      } else {
        setStatus('no hands');
      }
      drawDebug(null);
      return;
    }

    if (results.multiHandLandmarks.length > 1) {
      setStatus('multiple hands — show single hand');
      drawDebug(null);
      return;
    }

    const lm = results.multiHandLandmarks[0];
    drawDebug(lm);
    const twoDetected = isTwoFinger(lm);
    const tNow = now();

    // two-finger lock engage
    if (twoDetected) {
      if (!twoLock) {
        if (!twoLockStart) twoLockStart = tNow;
        if (tNow - twoLockStart >= SETTINGS.twoHold) {
          twoLock = true;
          twoPrev = { i: { x: lm[TIP.index].x, y: lm[TIP.index].y }, m: { x: lm[TIP.middle].x, y: lm[TIP.middle].y } };
          twoSmoothed = { i: { ...twoPrev.i }, m: { ...twoPrev.m } };
          twoLastSeen = tNow;
          waveBuffer.length = 0;
          setStatus('two-finger locked — tracking');
          hideDots();
        } else {
          setStatus('two-finger detected — hold to lock');
        }
      } else {
        twoLastSeen = tNow;
      }
    } else {
      twoLockStart = 0;
    }

    // twoLock tracking
    if (twoLock) {
      if (twoDetected) {
        const cur = { i: { x: lm[TIP.index].x, y: lm[TIP.index].y }, m: { x: lm[TIP.middle].x, y: lm[TIP.middle].y } };
        twoSmoothed.i = smooth(twoSmoothed.i, cur.i, SMOOTH_ALPHA);
        twoSmoothed.m = smooth(twoSmoothed.m, cur.m, SMOOTH_ALPHA);

        // show dots
        const vp_i = normalizedToViewport(twoSmoothed.i);
        const vp_m = normalizedToViewport(twoSmoothed.m);
        try {
          showDot(dot1, vp_i.x, vp_i.y);
          showDot(dot2, vp_m.x, vp_m.y);
        } catch (e) { /* ignore */ }

        if (twoPrev) {
          const dy_i = twoSmoothed.i.y - twoPrev.i.y;
          const dy_m = twoSmoothed.m.y - twoPrev.m.y;
          const dy = (dy_i + dy_m) / 2;
          const MIN_DELTA = 0.0015;
          if (Math.abs(dy) > MIN_DELTA) {
            let scrollPx = dy * SETTINGS.sensitivity;
            if (SETTINGS.invert) scrollPx = -scrollPx;
            const currentY = window.top.scrollY || window.top.pageYOffset;
            const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.top.innerHeight);
            if (!((currentY <= 0 && scrollPx < 0) || (currentY >= maxScroll - 1 && scrollPx > 0))) {
              window.top.scrollBy({ top: scrollPx, left: 0, behavior: 'instant' });
              setStatus('tracking — scrolling ' + Math.round(scrollPx));
            } else {
              setStatus('tracking — at page boundary');
            }
          } else {
            setStatus('tracking — stable');
          }

          // wave detection for lateral nav
          waveBuffer.push({ x: twoSmoothed.i.x, t: tNow });
          while (waveBuffer.length > 0 && (tNow - waveBuffer[0].t) > 300) waveBuffer.shift();
          if (waveBuffer.length >= 3) {
            const first = waveBuffer[0], last = waveBuffer[waveBuffer.length - 1];
            const dx = last.x - first.x;
            const dt = (last.t - first.t) / 1000;
            const vx = dx / Math.max(dt, 0.001);
            const DX_WAVE = 0.07, VX_WAVE = 0.6;
            if (Math.abs(dx) > DX_WAVE && Math.abs(vx) > VX_WAVE) {
              if (tNow - lastNavTime > NAV_COOLDOWN) {
                if (dx > 0) {
                  try { window.top.history.back(); setStatus('wave → BACK'); } catch (e) { setStatus('back failed'); }
                } else {
                  try { window.top.history.forward(); setStatus('wave → FORWARD'); } catch (e) { setStatus('forward failed'); }
                }
                lastNavTime = tNow;
                waveBuffer.length = 0;
              } else {
                setStatus('wave detected — cooldown');
              }
            }
          }
        }

        twoPrev = { i: { ...twoSmoothed.i }, m: { ...twoSmoothed.m } };
      } else {
        // lost current frame but keep lock temporarily (handled earlier)
        if (tNow - twoLastSeen > SETTINGS.lostTimeout) {
          twoLock = false; twoPrev = null; twoSmoothed = null; waveBuffer.length = 0; hideDots(); setStatus('tracking timeout — released');
        } else {
          if (twoSmoothed) {
            const vp_i = normalizedToViewport(twoSmoothed.i);
            const vp_m = normalizedToViewport(twoSmoothed.m);
            showDot(dot1, vp_i.x, vp_i.y);
            showDot(dot2, vp_m.x, vp_m.y);
            setStatus('tracking — briefly occluded');
          }
        }
      }
    }

    // fist fallback scroll behavior
    const handSize = computeHandSize(lm);
    const fist = isFist(lm, handSize, 0.55);
    if (fist) {
      if (!fistEngaged) {
        if (!fistStart) fistStart = now();
        if (now() - fistStart > 140) {
          fistEngaged = true;
          fistPrevY = lm[TIP.index].y;
          setStatus('fist engaged (scroll)');
        }
      } else {
        const curY = lm[TIP.index].y;
        const dy = curY - (fistPrevY || curY);
        fistPrevY = curY;
        let scrollPx = dy * SETTINGS.sensitivity;
        if (SETTINGS.invert) scrollPx = -scrollPx;
        const currentY = window.top.scrollY || window.top.pageYOffset;
        const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.top.innerHeight);
        if (!((currentY <= 0 && scrollPx < 0) || (currentY >= maxScroll - 1 && scrollPx > 0))) {
          window.top.scrollBy({ top: scrollPx, left: 0, behavior: 'instant' });
          setStatus('fist scroll ' + Math.round(scrollPx));
        } else {
          setStatus('fist at page boundary');
        }
      }
    } else {
      fistStart = 0;
      if (fistEngaged) { fistEngaged = false; fistPrevY = null; setStatus('fist released'); }
    }
  } // end onResults

  // Initialize MediaPipe Hands + Camera
  async function init() {
    try {
      setStatus('initializing MediaPipe Hands');
      const hands = new Hands({ locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}` });
      hands.setOptions({
        maxNumHands: 1,
        modelComplexity: 1,
        minDetectionConfidence: 0.6,
        minTrackingConfidence: 0.6
      });
      hands.onResults(onResults);

      const camera = new Camera(video, {
        onFrame: async () => { await hands.send({ image: video }); },
        width: 640, height: 480
      });

      await camera.start();
      preview.style.display = 'block';
      setStatus('camera started — show 2 fingers to lock');
    } catch (err) {
      console.error('camera init error', err);
      setStatus('camera error: ' + (err && err.message ? err.message : err));
    }
  }

  // Stop logic (Stop button sends message to parent page to remove iframe)
  stopBtn.addEventListener('click', () => {
    try { window.parent.postMessage({ hgAction: 'stop' }, '*'); } catch (e) { }
  });

  // listen for parent stop message as well (not strictly necessary)
  window.addEventListener('message', (ev) => {
    if (ev.data && ev.data.hgAction === 'stop') {
      // attempt to gracefully stop by hiding UI
      preview.style.display = 'none';
      hideDots();
      setStatus('stopped');
    }
  });

  // start
  init();
})();
