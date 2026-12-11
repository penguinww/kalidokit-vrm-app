import {
  FilesetResolver,
  FaceLandmarker,
  PoseLandmarker,
  HandLandmarker,
  DrawingUtils,
} from "@mediapipe/tasks-vision";

const WASM_CDN =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm";

const MODEL_URLS = {
  face: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
  pose: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task",
  hand: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
};

export class MediaPipeTracker {
  constructor(videoEl, canvasEl) {
    this.videoEl = videoEl;
    this.canvasEl = canvasEl;
    this.ctx = canvasEl.getContext("2d");
    this.drawingUtils = new DrawingUtils(this.ctx);

    this.faceLandmarker = null;
    this.poseLandmarker = null;
    this.handLandmarker = null;

    this.stream = null;
    this.isReady = false;
    this.isInitializing = false;
    this.isRunning = false;
    this._lastVideoTime = -1;
    this._lastTimestampMs = 0;
  }

  async init(onStatus) {
    if (this.isReady) return;
    if (this.isInitializing) return;
    this.isInitializing = true;

    try {
      onStatus?.("Loading MediaPipe WASM runtime…");
      const vision = await FilesetResolver.forVisionTasks(WASM_CDN);

      onStatus?.("Loading Face, Pose & Hand models…");
      const [face, pose, hand] = await Promise.all([
        this._createWithFallback((delegate) =>
          FaceLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath: MODEL_URLS.face, delegate },
            runningMode: "VIDEO",
            numFaces: 1,
            outputFaceBlendshapes: true,
            outputFacialTransformationMatrixes: true,
            minFaceDetectionConfidence: 0.5,
            minFacePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          })
        ),
        this._createWithFallback((delegate) =>
          PoseLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath: MODEL_URLS.pose, delegate },
            runningMode: "VIDEO",
            numPoses: 1,
            minPoseDetectionConfidence: 0.5,
            minPosePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          })
        ),
        this._createWithFallback((delegate) =>
          HandLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath: MODEL_URLS.hand, delegate },
            runningMode: "VIDEO",
            numHands: 2,
            minHandDetectionConfidence: 0.5,
            minHandPresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          })
        ),
      ]);

      this.faceLandmarker = face;
      this.poseLandmarker = pose;
      this.handLandmarker = hand;
      this.isReady = true;
    } finally {
      this.isInitializing = false;
    }
  }

  async _createWithFallback(factory) {
    try {
      return await factory("GPU");
    } catch (gpuErr) {
      console.warn("GPU delegate unavailable, falling back to CPU:", gpuErr);
      return await factory("CPU");
    }
  }

  async startWebcam(onStatus) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        "Webcam API unavailable. Please open this app over HTTPS or localhost."
      );
    }

    onStatus?.("Requesting webcam access…");
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 640 },
        height: { ideal: 480 },
        facingMode: "user",
      },
      audio: false,
    });

    this.videoEl.srcObject = this.stream;
    await new Promise((resolve) => {
      if (this.videoEl.readyState >= 2) {
        resolve();
      } else {
        this.videoEl.onloadeddata = () => resolve();
      }
    });
    await this.videoEl.play();

    this.canvasEl.width = this.videoEl.videoWidth || 640;
    this.canvasEl.height = this.videoEl.videoHeight || 480;
    this._lastVideoTime = -1;

    if (!this.isReady) {
      await this.init(onStatus);
    }

    this.isRunning = true;
  }

  stopWebcam() {
    this.isRunning = false;
    this._lastVideoTime = -1;

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    this.videoEl.srcObject = null;
    this.ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
  }

  /**
   * Process the latest webcam frame (if a new frame is available) and draw
   * 2D skeleton landmarks onto the corner preview canvas.
   * Returns holistic-compatible results or null if no new video frame arrived.
   */
  detectFrame(timestampMs) {
    if (
      !this.isRunning ||
      !this.isReady ||
      this.videoEl.readyState < 2 ||
      this.videoEl.videoWidth === 0
    ) {
      return null;
    }

    if (this.videoEl.currentTime === this._lastVideoTime) {
      return null;
    }
    this._lastVideoTime = this.videoEl.currentTime;

    // MediaPipe Tasks Vision requires strictly monotonically increasing integer timestamps
    let ts = Math.floor(timestampMs);
    if (ts <= this._lastTimestampMs) {
      ts = this._lastTimestampMs + 1;
    }
    this._lastTimestampMs = ts;

    const faceRes = this.faceLandmarker.detectForVideo(this.videoEl, ts);
    const poseRes = this.poseLandmarker.detectForVideo(this.videoEl, ts);
    const handRes = this.handLandmarker.detectForVideo(this.videoEl, ts);

    const poseLandmarks = poseRes.landmarks?.[0] ?? null;

    // Map detected hands to Holistic's anatomical leftHandLandmarks / rightHandLandmarks.
    // Note: HandLandmarker assumes a mirrored input image, so on raw webcam frames
    // categoryName "Left" corresponds to the user's anatomical right hand, and "Right"
    // to the user's anatomical left hand. When pose wrists (15=left, 16=right) are
    // visible, we verify by wrist proximity for extra robustness.
    let leftHandLandmarks = null;
    let rightHandLandmarks = null;
    let leftHandWorld = null;
    let rightHandWorld = null;
    if (handRes.landmarks?.length) {
      const poseLeftWrist = poseLandmarks?.[15];
      const poseRightWrist = poseLandmarks?.[16];

      for (let i = 0; i < handRes.landmarks.length; i++) {
        const hand = handRes.landmarks[i];
        const label = handRes.handedness?.[i]?.[0]?.categoryName;
        let isAnatomicalLeft = label === "Right";

        if (poseLeftWrist && poseRightWrist && hand[0]) {
          const dLeft = Math.hypot(
            hand[0].x - poseLeftWrist.x,
            hand[0].y - poseLeftWrist.y
          );
          const dRight = Math.hypot(
            hand[0].x - poseRightWrist.x,
            hand[0].y - poseRightWrist.y
          );
          if (Math.min(dLeft, dRight) < 0.22) {
            isAnatomicalLeft = dLeft < dRight;
          }
        }

        const world = handRes.worldLandmarks?.[i] ?? null;
        if (isAnatomicalLeft && !leftHandLandmarks) {
          leftHandLandmarks = hand;
          leftHandWorld = world;
        } else if (!isAnatomicalLeft && !rightHandLandmarks) {
          rightHandLandmarks = hand;
          rightHandWorld = world;
        } else if (!leftHandLandmarks) {
          leftHandLandmarks = hand;
          leftHandWorld = world;
        } else if (!rightHandLandmarks) {
          rightHandLandmarks = hand;
          rightHandWorld = world;
        }
      }
    }

    const results = {
      faceLandmarks: faceRes.faceLandmarks?.[0] ?? null,
      faceBlendshapes: faceRes.faceBlendshapes?.[0]?.categories ?? null,
      faceMatrix: faceRes.facialTransformationMatrixes?.[0]?.data ?? null,
      poseLandmarks,
      poseWorldLandmarks: poseRes.worldLandmarks?.[0] ?? null,
      leftHandLandmarks,
      rightHandLandmarks,
      leftHandWorld,
      rightHandWorld,
      imageSize: this.getVideoSize(),
    };

    this._drawOverlay(results);
    return results;
  }

  _drawOverlay(results) {
    const w = this.videoEl.videoWidth;
    const h = this.videoEl.videoHeight;
    if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
      this.canvasEl.width = w;
      this.canvasEl.height = h;
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.clearRect(0, 0, w, h);

    // Pose skeleton
    if (results.poseLandmarks) {
      this.drawingUtils.drawConnectors(
        results.poseLandmarks,
        PoseLandmarker.POSE_CONNECTIONS,
        { color: "#38bdf8", lineWidth: 3 }
      );
      this.drawingUtils.drawLandmarks(results.poseLandmarks, {
        color: "#f43f5e",
        radius: 3,
        lineWidth: 1,
      });
    }

    // Face mesh + iris highlights
    if (results.faceLandmarks) {
      this.drawingUtils.drawConnectors(
        results.faceLandmarks,
        FaceLandmarker.FACE_LANDMARKS_TESSELATION,
        { color: "rgba(226, 232, 240, 0.25)", lineWidth: 0.7 }
      );
      this.drawingUtils.drawConnectors(
        results.faceLandmarks,
        FaceLandmarker.FACE_LANDMARKS_LIPS,
        { color: "#f472b6", lineWidth: 1.5 }
      );
      if (results.faceLandmarks.length >= 478) {
        this.drawingUtils.drawLandmarks(
          [results.faceLandmarks[468], results.faceLandmarks[473]],
          { color: "#facc15", radius: 2.5 }
        );
      }
    }

    // Hands
    if (results.leftHandLandmarks) {
      this.drawingUtils.drawConnectors(
        results.leftHandLandmarks,
        HandLandmarker.HAND_CONNECTIONS,
        { color: "#f43f5e", lineWidth: 3 }
      );
      this.drawingUtils.drawLandmarks(results.leftHandLandmarks, {
        color: "#38bdf8",
        radius: 2.5,
      });
    }
    if (results.rightHandLandmarks) {
      this.drawingUtils.drawConnectors(
        results.rightHandLandmarks,
        HandLandmarker.HAND_CONNECTIONS,
        { color: "#22d3ee", lineWidth: 3 }
      );
      this.drawingUtils.drawLandmarks(results.rightHandLandmarks, {
        color: "#f43f5e",
        radius: 2.5,
      });
    }

    ctx.restore();
  }

  getVideoSize() {
    return {
      width: this.videoEl.videoWidth || 640,
      height: this.videoEl.videoHeight || 480,
    };
  }

  dispose() {
    this.stopWebcam();
    this.faceLandmarker?.close();
    this.poseLandmarker?.close();
    this.handLandmarker?.close();
  }
}
