import * as THREE from "three";
import "./style.css";
import { VRMScene } from "./vrmScene.js";
import { VRMRig } from "./vrmRig.js";
import { MediaPipeTracker } from "./tracker.js";

// DOM references
const viewportEl = document.getElementById("viewport");
const hudPanelEl = document.getElementById("hud-panel");
const mobileDrawerBtn = document.getElementById("mobile-drawer-btn");
const webcamBtn = document.getElementById("webcam-btn");
const resetCameraBtn = document.getElementById("reset-camera-btn");
const resetCameraMobileBtn = document.getElementById("reset-camera-mobile-btn");
const mirrorToggle = document.getElementById("mirror-toggle");
const smoothingSlider = document.getElementById("smoothing-slider");
const smoothingValue = document.getElementById("smoothing-value");
const vrmFileInput = document.getElementById("vrm-file-input");
const modelNameEl = document.getElementById("model-name");
const statusTextEl = document.getElementById("status-text");
const statusDotEl = document.getElementById("status-dot");
const fpsBadgeEl = document.getElementById("fps-badge");
const previewCardEl = document.getElementById("preview-card");
const previewPlaceholderEl = document.getElementById("preview-placeholder");
const webcamVideoEl = document.getElementById("webcam-video");
const landmarkCanvasEl = document.getElementById("landmark-canvas");
const dropOverlayEl = document.getElementById("drop-overlay");
const chipFace = document.getElementById("chip-face");
const chipPose = document.getElementById("chip-pose");
const chipHands = document.getElementById("chip-hands");

// Core engines
const vrmScene = new VRMScene(viewportEl);
const vrmRig = new VRMRig();
const tracker = new MediaPipeTracker(webcamVideoEl, landmarkCanvasEl);

function setStatus(message, state = "idle") {
  statusTextEl.textContent = message;
  statusDotEl.dataset.state = state;
}

function updateDetectionChips(results) {
  chipFace.classList.toggle("is-detected", Boolean(results?.faceLandmarks));
  chipPose.classList.toggle("is-detected", Boolean(results?.poseLandmarks));
  chipHands.classList.toggle(
    "is-detected",
    Boolean(results?.leftHandLandmarks || results?.rightHandLandmarks)
  );
}

// Sync native range slider CSS variables and accessible value text
function syncSmoothingSlider() {
  const val = Number(smoothingSlider.value);
  smoothingSlider.style.setProperty("--attr-min", smoothingSlider.min || "0");
  smoothingSlider.style.setProperty("--attr-max", smoothingSlider.max || "90");
  smoothingSlider.style.setProperty("--control-value", String(val));
  smoothingSlider.setAttribute("aria-valuetext", `${val}% smoothing`);
  smoothingValue.textContent = `${val}%`;
  vrmRig.smoothing = val / 100;
}

syncSmoothingSlider();
smoothingSlider.addEventListener("input", syncSmoothingSlider);

// Mirror Mode toggle
function syncMirrorMode() {
  const mirrored = mirrorToggle.checked;
  vrmRig.mirrorMode = mirrored;
  previewCardEl.classList.toggle("is-mirrored", mirrored);
}
syncMirrorMode();
mirrorToggle.addEventListener("change", syncMirrorMode);

// Reset camera view (desktop + mobile)
resetCameraBtn.addEventListener("click", () => {
  vrmScene.resetCamera();
});
resetCameraMobileBtn.addEventListener("click", () => {
  vrmScene.resetCamera();
});

// Mobile collapsible settings drawer
mobileDrawerBtn.addEventListener("click", () => {
  const expanded = hudPanelEl.classList.toggle("is-expanded");
  mobileDrawerBtn.setAttribute("aria-expanded", String(expanded));
  mobileDrawerBtn.textContent = expanded ? "Close" : "Settings";
});

// Tap corner preview on mobile to toggle compact vs larger PiP view
previewCardEl.addEventListener("click", () => {
  if (window.matchMedia("(max-width: 640px)").matches) {
    previewCardEl.classList.toggle("is-large");
  }
});

// Start / Stop Webcam button
webcamBtn.addEventListener("click", async () => {
  if (tracker.isRunning) {
    tracker.stopWebcam();
    vrmRig.resetExpressions(vrmScene.currentVrm);
    updateDetectionChips(null);
    webcamBtn.textContent = "Start Webcam";
    webcamBtn.classList.remove("is-active");
    previewPlaceholderEl.hidden = false;
    setStatus("Webcam stopped. Avatar returned to idle pose.", "idle");
    return;
  }

  webcamBtn.disabled = true;
  webcamBtn.textContent = "Starting…";
  setStatus("Initializing webcam and MediaPipe models…", "loading");

  try {
    await tracker.startWebcam((msg) => setStatus(msg, "loading"));
    previewPlaceholderEl.hidden = true;
    webcamBtn.textContent = "Stop Webcam";
    webcamBtn.classList.add("is-active");
    setStatus("Tracking live — face, body & hands active.", "active");
  } catch (err) {
    console.error("Webcam startup failed:", err);
    tracker.stopWebcam();
    previewPlaceholderEl.hidden = false;
    webcamBtn.textContent = "Start Webcam";
    webcamBtn.classList.remove("is-active");
    setStatus(err?.message || "Unable to start webcam.", "error");
  } finally {
    webcamBtn.disabled = false;
  }
});

// Custom .vrm file loader (input + drag & drop)
async function loadCustomVRMFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".vrm")) {
    setStatus("Please select a valid .vrm file.", "error");
    return;
  }

  setStatus(`Loading ${file.name}…`, "loading");
  try {
    const vrm = await vrmScene.loadVRMFromFile(file, (pct) => {
      setStatus(`Loading ${file.name} (${pct}%)…`, "loading");
    });
    const spec = vrm.meta?.metaVersion === "0" ? "VRM 0.x" : "VRM 1.0";
    modelNameEl.textContent = `${file.name} (${spec})`;
    modelNameEl.title = file.name;
    setStatus(
      tracker.isRunning
        ? `Loaded ${file.name} — tracking live.`
        : `Loaded ${file.name}. Click Start Webcam to track.`,
      tracker.isRunning ? "active" : "idle"
    );
  } catch (err) {
    console.error("Failed to load VRM:", err);
    setStatus(`Failed to load ${file.name}: ${err.message}`, "error");
  }
}

vrmFileInput.addEventListener("change", (event) => {
  const file = event.target.files?.[0];
  if (file) {
    loadCustomVRMFile(file);
    vrmFileInput.value = "";
  }
});

// Drag-and-drop .vrm support on window
let dragCounter = 0;
window.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragCounter++;
  dropOverlayEl.hidden = false;
});
window.addEventListener("dragover", (e) => {
  e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  e.preventDefault();
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) dropOverlayEl.hidden = true;
});
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragCounter = 0;
  dropOverlayEl.hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (file) loadCustomVRMFile(file);
});

// Load default VRM avatar on startup
(async () => {
  setStatus("Loading default VRM avatar…", "loading");
  try {
    const vrm = await vrmScene.loadDefaultVRM((pct) => {
      setStatus(`Loading default VRM avatar (${pct}%)…`, "loading");
    });
    const spec = vrm.meta?.metaVersion === "0" ? "VRM 0.x" : "VRM 1.0";
    modelNameEl.textContent = `Seed-san.vrm (${spec})`;
    setStatus("Avatar ready. Click Start Webcam to begin tracking.", "idle");
  } catch (err) {
    console.error("Default VRM load failed:", err);
    setStatus(
      "Could not load default VRM. Upload a .vrm file to continue.",
      "error"
    );
  }
})();

// Main Animation & Tracking Loop
const clock = new THREE.Clock();
let frameCount = 0;
let fpsLastTime = performance.now();

function animate(now) {
  requestAnimationFrame(animate);

  const delta = Math.min(clock.getDelta(), 0.1);

  if (tracker.isRunning) {
    const results = tracker.detectFrame(now);
    if (results) {
      updateDetectionChips(results);
      vrmRig.applyTrackingResults(vrmScene, results, tracker.getVideoSize());
    }
  }

  vrmScene.update(delta, tracker.isRunning);

  // Update FPS badge twice per second
  frameCount++;
  if (now - fpsLastTime >= 500) {
    const fps = Math.round((frameCount * 1000) / (now - fpsLastTime));
    fpsBadgeEl.textContent = `${fps} FPS`;
    frameCount = 0;
    fpsLastTime = now;
  }
}

requestAnimationFrame(animate);

window.addEventListener("beforeunload", () => {
  tracker.dispose();
  vrmScene.dispose();
});
