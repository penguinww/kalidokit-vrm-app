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
