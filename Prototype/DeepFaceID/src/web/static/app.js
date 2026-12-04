const startScreen = document.getElementById('start-screen');
const consentScreen = document.getElementById('consent-screen');
const mainScreen = document.getElementById('main-screen');
const completionScreen = document.getElementById('completion-screen');
const startBtn = document.getElementById('start-btn');
const consentCheckbox = document.getElementById('consent-checkbox');
const consentBackBtn = document.getElementById('consent-back-btn');
const consentContinueBtn = document.getElementById('consent-continue-btn');
const resetBtn = document.getElementById('reset-btn');
const tryAgainBtn = document.getElementById('try-again-btn');
const permissionError = document.getElementById('permission-error');
const webcam = document.getElementById('webcam');
const overlay = document.getElementById('overlay');
const actionPrompt = document.getElementById('action-prompt');
const progressFill = document.getElementById('progress-fill');
const statusText = document.getElementById('status-text');
const finalStatus = document.getElementById('final-status');
const finalStatusIcon = document.getElementById('final-status-icon');
const confidenceDisplay = document.getElementById('confidence-display');
const successSound = document.getElementById('success-sound');
const failSound = document.getElementById('fail-sound');
const sessionNameInput = document.getElementById('session-name');
const sessionError = document.getElementById('session-error');
const idPhotoInput = document.getElementById('id-photo-input');
const idPhotoStatus = document.getElementById('id-photo-status');

const LAST_SESSION_NAME_KEY = 'deepfaceid:last-session-name';

let ws = null;
let stream = null;
let ctx = null;
let frameInterval = null;
let drawInterval = null;
let lastCompletedAction = null;
let lastServerData = null;
let canvasInitialized = false;
let currentDeepfakeLabel = null;
let idPhotoEnrolled = false;
let wsConnectedOnce = false;
let sessionEndingCleanly = false;

let target_fps = 30;
let frameCaptureInterval = 1000 / target_fps;

function sanitizeSessionName(name) {
    return name.trim().replace(/\s+/g, '_').toLowerCase();
}

function showSessionError(message) {
    sessionError.textContent = message;
    sessionError.classList.remove('hidden');
    sessionNameInput.classList.add('input-error');
    startBtn.disabled = true;
}

function clearSessionError() {
    sessionError.classList.add('hidden');
    sessionNameInput.classList.remove('input-error');
    startBtn.disabled = false;
}

function showScreen(screen) {
    [startScreen, consentScreen, mainScreen, completionScreen].forEach(s => s.classList.remove('active'));
    screen.classList.add('active');
}

async function requestCamera() {
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            video: {
                facingMode: 'user',
                width: { ideal: 640 },
                height: { ideal: 480 }
            }
        });
        webcam.srcObject = stream;
        await webcam.play();
        stream.getVideoTracks()[0].addEventListener('ended', handleCameraLost);
        return true;
    } catch (err) {
        let message = 'Camera access denied. Please allow camera permissions.';
        if (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') {
            message = 'No camera found. Please connect a camera and try again.';
        } else if (err.name === 'NotReadableError') {
            message = 'Camera is already in use by another application.';
        }
        permissionError.textContent = message;
        permissionError.classList.remove('hidden');
        return false;
    }
}

function handleCameraLost() {
    if (!mainScreen.classList.contains('active')) return;
    endSessionWithError('Camera disconnected. Please check your camera and try again.');
}

function connectWebSocket(sessionName, deepfakeLabel) {
    wsConnectedOnce = false;
    sessionEndingCleanly = false;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const encodedName = encodeURIComponent(sessionName);
    const encodedLabel = encodeURIComponent(deepfakeLabel || '');
    ws = new WebSocket(`${protocol}//${window.location.host}/ws?session_name=${encodedName}&deepfake_label=${encodedLabel}`);

    ws.onopen = () => {
        console.log('WebSocket connected');
        wsConnectedOnce = true;
        startFrameCapture();
        startDrawLoop();
    };

    ws.onmessage = (event) => {
        const data = JSON.parse(event.data);
        handleServerResponse(data);
    };

    ws.onclose = () => {
        console.log('WebSocket closed');
        stopFrameCapture();
        stopDrawLoop();
        if (sessionEndingCleanly || !mainScreen.classList.contains('active')) return;

        endSessionWithError(wsConnectedOnce
            ? 'Connection to the server was lost. Please try again.'
            : 'Could not connect to the server. Please check it is running and try again.');
    };

    ws.onerror = (err) => {
        console.error('WebSocket error:', err);
    };
}

function endSessionWithError(message) {
    sessionEndingCleanly = true;
    stopFrameCapture();
    stopDrawLoop();
    if (ws) ws.close();
    if (stream) {
        stream.getTracks().forEach(track => track.stop());
        stream = null;
    }
    showCompletion({ status: 'error', status_text: message });
}

function startFrameCapture() {
    frameInterval = setInterval(captureAndSendFrame, frameCaptureInterval);
}

function stopFrameCapture() {
    if (frameInterval) {
        clearInterval(frameInterval);
        frameInterval = null;
    }
}

function startDrawLoop() {
    ctx = overlay.getContext('2d');
    drawInterval = setInterval(drawOverlay, frameCaptureInterval);
}

function stopDrawLoop() {
    if (drawInterval) {
        clearInterval(drawInterval);
        drawInterval = null;
    }
}

function initCanvasSize() {
    if (webcam.videoWidth === 0) return false;
    
    const container = webcam.parentElement;
    const containerW = container.clientWidth;
    const containerH = container.clientHeight;
    const videoW = webcam.videoWidth;
    const videoH = webcam.videoHeight;
    
    const containerAspect = containerW / containerH;
    const videoAspect = videoW / videoH;
    
    let displayW, displayH;
    if (videoAspect > containerAspect) {
        displayW = containerW;
        displayH = containerW / videoAspect;
    } else {
        displayH = containerH;
        displayW = containerH * videoAspect;
    }
    
    overlay.width = videoW;
    overlay.height = videoH;
    overlay.style.width = displayW + 'px';
    overlay.style.height = displayH + 'px';
    
    canvasInitialized = true;
    return true;
}

let frameCaptureInFlight = false;
const frameWorker = new Worker('/static/frameWorker.js');

frameWorker.onmessage = (event) => {
    frameCaptureInFlight = false;
    const blob = event.data.blob;
    if (blob && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(blob);
    }
};

async function captureAndSendFrame() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (webcam.videoWidth === 0) return;
    // Encoding happens in frameWorker (off the main thread); if a capture is
    // still in flight, skip this tick rather than queue up behind it — keeps
    // only the latest frame moving, same as the server's own frame queue.
    if (frameCaptureInFlight) return;

    frameCaptureInFlight = true;
    const bitmap = await createImageBitmap(webcam);
    frameWorker.postMessage({ bitmap, quality: 0.7 }, [bitmap]);
}

function handleServerResponse(data) {
    if (data.type === 'error') {
        console.error('Server error:', data.message);
        endSessionWithError(data.message || 'The server reported an error. Please try again.');
        return;
    }

    if (data.type === 'reset_ack') {
        lastCompletedAction = null;
        lastServerData = null;
        return;
    }

    if (data.type === 'result') {
        lastServerData = data;
        updateUI(data);

        if (data.completed_action && data.completed_action !== lastCompletedAction) {
            lastCompletedAction = data.completed_action;
            playSuccessSound();
            showActionCompleteFlash(data.completed_action);
        }

        if (data.final) {
            showCompletion(data);
        }
    }
}

function updateUI(data) {
    if (data.action) {
        actionPrompt.textContent = data.action;
    } else {
        actionPrompt.textContent = '';
    }

    progressFill.style.width = `${(data.progress || 0) * 100}%`;
    statusText.textContent = data.status_text || '';
}

function drawOverlay() {
    if (!ctx) return;
    if (!initCanvasSize()) return;

    ctx.clearRect(0, 0, overlay.width, overlay.height);

    const faceDetected = lastServerData ? lastServerData.face_detected : false;
    drawAlignmentCircle(faceDetected);
    drawDeepfakeScore();      // Uncomment to show deepfake score on overlay during verification
}

function getScoreColor(score) {
    if (score < 0.20) return '#00ff88';
    if (score <= 0.50) return '#ffcc00';
    return '#ff4444';
}

function drawDeepfakeScore() {
    if (!lastServerData) return;
    const score = lastServerData.passive_score_smooth;
    if (score === undefined || score === null) return;

    const pct = Math.round(score * 100);
    const text = `Deepfake Score: ${pct} %`;
    const w = overlay.width;
    const fontSize = 28;

    ctx.save();
    ctx.scale(-1, 1);
    ctx.translate(-w, 0);

    ctx.font = `${fontSize}px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`;
    const metrics = ctx.measureText(text);
    const x = 20;
    const y = 20 + fontSize;
    const pad = 8;

    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.fillRect(x - pad, y - fontSize - pad / 2, metrics.width + pad * 2, fontSize + pad * 2);

    ctx.fillStyle = getScoreColor(score);
    ctx.fillText(text, x, y);

    ctx.restore();
}

function drawAlignmentCircle(faceDetected) {
    const w = overlay.width;
    const h = overlay.height;
    const centerX = w / 2;
    const centerY = h / 2 - h * 0.05;
    const radius = Math.min(w, h) * 0.35;

    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, 0, 2 * Math.PI);
    ctx.strokeStyle = faceDetected ? '#00ff88' : 'rgba(255, 255, 255, 0.5)';
    ctx.lineWidth = 3;
    ctx.setLineDash(faceDetected ? [] : [10, 10]);
    ctx.stroke();
    ctx.setLineDash([]);
}


function showActionCompleteFlash(action) {
    const flash = document.createElement('div');
    flash.className = 'action-complete-flash';
    flash.textContent = `✓ ${action}`;
    document.body.appendChild(flash);
    setTimeout(() => flash.remove(), 1000);
}

function playSuccessSound() {
    successSound.currentTime = 0;
    successSound.play().catch(() => {});
}

function showCompletion(data) {
    sessionEndingCleanly = true;
    stopFrameCapture();
    stopDrawLoop();
    if (ws) ws.close();

    const statusLabels = { pass: 'Verified', fail: 'Not Verified', error: 'Error', inconclusive: 'Inconclusive' };
    const statusIcons = { pass: '✓', fail: '✕', error: '!', inconclusive: '?' };
    const warnStatuses = ['error', 'inconclusive'];
    const statusClass = data.status === 'pass' ? 'pass' : (warnStatuses.includes(data.status) ? 'warn' : 'fail');

    finalStatus.textContent = statusLabels[data.status] || data.status_text || '';
    finalStatus.className = statusClass;
    finalStatusIcon.textContent = statusIcons[data.status] || statusIcons.fail;
    finalStatusIcon.className = statusClass;

    const detailLines = [];
    if (data.status_text) detailLines.push(data.status_text);
    const score = data.deepfake_score;
    if (score !== undefined && score !== null) {
        detailLines.push(`Deepfake Score: ${(score * 100).toFixed(0)}%`);
    }
    confidenceDisplay.textContent = detailLines.join(' · ');
    confidenceDisplay.className = 'confidence-display';

    if (data.status === 'pass') {
        playSuccessSound();
    } else {
        failSound.currentTime = 0;
        failSound.play().catch(() => {});
    }

    showScreen(completionScreen);
}

function reset() {
    sessionEndingCleanly = true;
    stopFrameCapture();
    stopDrawLoop();
    if (ws) ws.close();
    if (stream) {
        stream.getTracks().forEach(track => track.stop());
        stream = null;
    }
    lastCompletedAction = null;
    lastServerData = null;
    canvasInitialized = false;
    currentDeepfakeLabel = null;
    pendingSessionName = null;
    consentCheckbox.checked = false;
    consentContinueBtn.disabled = true;
    clearSessionError();
    permissionError.classList.add('hidden');
    showScreen(startScreen);
}

function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
}

async function enrollIdPhoto(file) {
    idPhotoStatus.textContent = 'Enrolling ID photo...';
    try {
        const dataUrl = await fileToDataUrl(file);
        const base64 = dataUrl.split(',')[1];
        const res = await fetch('/api/enroll-id-photo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ photo: base64 }),
        });
        const result = await res.json();
        idPhotoEnrolled = !!result.ok;
        idPhotoStatus.textContent = result.ok
            ? 'ID photo enrolled. Live face will be matched against it.'
            : `Could not enrol photo: ${result.error || 'unknown error'}`;
    } catch (err) {
        idPhotoEnrolled = false;
        idPhotoStatus.textContent = 'Could not reach the server to enrol the photo.';
    }
}

idPhotoInput.addEventListener('change', () => {
    const file = idPhotoInput.files && idPhotoInput.files[0];
    if (file) enrollIdPhoto(file);
});

let pendingSessionName = null;

function goToConsentScreen() {
    const sanitizedSessionName = sanitizeSessionName(sessionNameInput.value || '');
    if (!sanitizedSessionName) {
        showSessionError('* Please enter your name before starting.');
        return;
    }
    clearSessionError();
    sessionNameInput.value = sanitizedSessionName;
    localStorage.setItem(LAST_SESSION_NAME_KEY, sanitizedSessionName);
    pendingSessionName = sanitizedSessionName;

    showScreen(consentScreen);
}

async function startVerification() {
    if (!pendingSessionName) return;

    currentDeepfakeLabel = 'real';
    permissionError.classList.add('hidden');

    const cameraOk = await requestCamera();
    if (!cameraOk) return;

    showScreen(mainScreen);
    connectWebSocket(pendingSessionName, currentDeepfakeLabel);
}

function restoreLastSessionName() {
    const lastName = localStorage.getItem(LAST_SESSION_NAME_KEY);
    if (lastName) {
        sessionNameInput.value = lastName;
    }
}

sessionNameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
        event.preventDefault();
        goToConsentScreen();
    }
});

sessionNameInput.addEventListener('input', () => {
    if (sessionNameInput.value.trim()) {
        clearSessionError();
    }
});

consentCheckbox.addEventListener('change', () => {
    consentContinueBtn.disabled = !consentCheckbox.checked;
});

consentBackBtn.addEventListener('click', () => {
    pendingSessionName = null;
    consentCheckbox.checked = false;
    consentContinueBtn.disabled = true;
    showScreen(startScreen);
});

consentContinueBtn.addEventListener('click', startVerification);

restoreLastSessionName();
startBtn.addEventListener('click', goToConsentScreen);
resetBtn.addEventListener('click', reset);
tryAgainBtn.addEventListener('click', reset);
