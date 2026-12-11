# Kalidokit VRM — Real-Time Webcam-to-3D Avatar

A real-time full-body, hand, and facial expression tracking web app built with **Three.js**, **@pixiv/three-vrm** (VRM 0.x & VRM 1.0), **@mediapipe/tasks-vision**, **Kalidokit**, and **Vite**.

## Features

- Real-time **Face**, **Pose**, and **Hand** tracking via MediaPipe Tasks Vision (GPU delegate with automatic CPU fallback)
- Full **VRM 0.x and VRM 1.0** avatar support via `@pixiv/three-vrm` v3 (ships with official `Seed-san.vrm` default avatar + CDN fallback)
- Smooth `Quaternion.slerp`, `Vector3.lerp`, and blendshape `lerp` interpolation with a live **Smoothing** slider
- **Mirror Mode** toggle (reflection-style or unmirrored)
- **OrbitControls** (orbit, zoom, pan + Reset View)
- Custom **`.vrm`** upload (`<input type="file" accept=".vrm">` and drag-and-drop)
- Corner webcam preview with 2D skeleton, face mesh, and iris landmarks overlay
- Simple, clean **Mobile UI** with a collapsible top settings bar and tap-to-resize PiP preview

## Run Locally

```bash
npm install
npm run dev
```

Open `http://127.0.0.1:5173` in your browser and click **Start Webcam**.

## Production Build

```bash
npm run build
npm run preview
```

## Accuracy

Bones are retargeted by **aiming each bone in world space** at the direction measured by MediaPipe (pose world landmarks, per-finger hand world landmarks) instead of converting to model-dependent Euler angles. This behaves identically for VRM 0.x / 1.0 and for Mirror / non-mirror modes.

- **Pose**: `pose_landmarker_full` world landmarks (metric 3D) drive hips, spine, arms, forearms, legs and feet
- **Hands**: wrist orientation plus all 15 finger joints per hand, with roll that follows the palm
- **Head**: MediaPipe facial transformation matrix (auto-calibrated against landmark geometry)
- **Face**: the 52 MediaPipe blendshapes drive blink, visemes, smile and eye gaze (Kalidokit face solver is the fallback)
- **Smoothing**: adaptive, frame-rate independent filtering: steady when still, instantly responsive when moving

Run the headless geometry self-test (checks left/right, mirror, depth, fingers, head and expressions against real VRM models):

```bash
npm run verify                            # default Seed-san.vrm
node scripts/verify-rig.mjs path/to/model.vrm
```
