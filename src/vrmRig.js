import * as THREE from "three";
import * as Kalidokit from "kalidokit";
import { VRMHumanBoneName, VRMExpressionPresetName } from "@pixiv/three-vrm";

const clamp = Kalidokit.Utils.clamp;
const lerp = (current, target, alpha) => current + (target - current) * alpha;

// Scratch objects reused every frame to avoid GC pauses
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();
const _vec3 = new THREE.Vector3();

const FINGER_BONES = [
  ["RingProximal", "RingProximal"],
  ["RingIntermediate", "RingIntermediate"],
  ["RingDistal", "RingDistal"],
  ["IndexProximal", "IndexProximal"],
  ["IndexIntermediate", "IndexIntermediate"],
  ["IndexDistal", "IndexDistal"],
  ["MiddleProximal", "MiddleProximal"],
  ["MiddleIntermediate", "MiddleIntermediate"],
  ["MiddleDistal", "MiddleDistal"],
  // VRM 1.0 / three-vrm v3 maps thumb segments to Metacarpal -> Proximal -> Distal
  ["ThumbProximal", "ThumbMetacarpal"],
  ["ThumbIntermediate", "ThumbProximal"],
  ["ThumbDistal", "ThumbDistal"],
  ["LittleProximal", "LittleProximal"],
  ["LittleIntermediate", "LittleIntermediate"],
  ["LittleDistal", "LittleDistal"],
];

/**
 * Reflect a Kalidokit Euler rotation across the YZ symmetry plane (left <-> right)
 * when Mirror Mode is disabled.
 */
function reflectRotation(rot) {
  if (!rot) return { x: 0, y: 0, z: 0 };
  return {
    x: rot.x || 0,
    y: -(rot.y || 0),
    z: -(rot.z || 0),
    rotationOrder: rot.rotationOrder || "XYZ",
  };
}

export class VRMRig {
  constructor() {
    this.mirrorMode = true;
    // smoothing in [0, 0.95]: 0 = instant/snappy, higher = smoother/heavier damping
    this.smoothing = 0.55;
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.blinkLeft = 0;
    this.blinkRight = 0;
    this.expressionState = {
      aa: 0,
      ee: 0,
      ih: 0,
      oh: 0,
      ou: 0,
      happy: 0,
    };
  }

  /**
   * Convert UI smoothing factor [0..0.95] into a slerp/lerp alpha [0.05..1.0].
   */
  _alpha(baseWeight = 1.0) {
    const responsiveness = clamp(1.0 - this.smoothing, 0.06, 1.0);
    return clamp(responsiveness * baseWeight, 0.03, 1.0);
  }

  _rigRotation(vrm, isVrm0, boneName, rotation, dampener = 1, weight = 1.0) {
    if (!vrm?.humanoid || !rotation) return;
    const node = vrm.humanoid.getNormalizedBoneNode(boneName);
    if (!node) return;

    const rx = Number.isFinite(rotation.x) ? rotation.x : 0;
    const ry = Number.isFinite(rotation.y) ? rotation.y : 0;
    const rz = Number.isFinite(rotation.z) ? rotation.z : 0;

    // Kalidokit outputs rotations in VRM 0.x local space (model facing -Z).
    // For VRM 1.0 models (facing +Z), negate X and Z while keeping Y.
    const axisSign = isVrm0 ? 1 : -1;

    _euler.set(
      rx * dampener * axisSign,
      ry * dampener,
      rz * dampener * axisSign,
      rotation.rotationOrder || "XYZ"
    );
    _quat.setFromEuler(_euler);
    node.quaternion.slerp(_quat, this._alpha(weight));
  }

  _rigPosition(vrm, isVrm0, boneName, position, weight = 0.25) {
    if (!vrm?.humanoid || !position) return;
    const node = vrm.humanoid.getNormalizedBoneNode(boneName);
    if (!node) return;

    const px = Number.isFinite(position.x) ? position.x : 0;
    const py = Number.isFinite(position.y) ? position.y : 0;
    const pz = Number.isFinite(position.z) ? position.z : 0;

    const axisSign = isVrm0 ? 1 : -1;
    _vec3.set(px * axisSign, py, pz * axisSign);
    node.position.lerp(_vec3, this._alpha(weight));
  }

  _setExpression(vrm, presetName, targetValue, weight = 0.75) {
    const manager = vrm.expressionManager;
    if (!manager || !Number.isFinite(targetValue)) return;
    const current = manager.getValue(presetName) ?? 0;
    const next = lerp(current, clamp(targetValue, 0, 1), this._alpha(weight));
    manager.setValue(presetName, next);
  }

  /**
   * Main per-frame retargeting entry point from MediaPipe landmarks to VRM avatar.
   */
  applyTrackingResults(vrmScene, results, videoSize) {
    const vrm = vrmScene.currentVrm;
    if (!vrm) return;

    const isVrm0 = vrmScene.isVrm0;
    const mirror = this.mirrorMode;

    // 1. Face Tracking (Kalidokit.Face.solve)
    if (results.faceLandmarks && results.faceLandmarks.length >= 468) {
      // Clone landmarks because Kalidokit.Face.solve mutates x/y/z in place
      // when runtime === "mediapipe".
      const clonedFace = results.faceLandmarks.map((pt) => ({
        x: pt.x,
        y: pt.y,
        z: pt.z,
      }));

      const riggedFace = Kalidokit.Face.solve(clonedFace, {
        runtime: "mediapipe",
        imageSize: videoSize,
      });

      if (riggedFace) {
        this._applyFace(vrm, isVrm0, riggedFace, mirror);
      }
    }

    // 2. Full-Body Pose Tracking (Kalidokit.Pose.solve)
    let riggedPose = null;
    if (
      results.poseWorldLandmarks?.length >= 33 &&
      results.poseLandmarks?.length >= 33
    ) {
      // Ensure visibility is populated on world landmarks for Kalidokit's offscreen checks
      const pose3D = results.poseWorldLandmarks.map((pt, i) => ({
        x: pt.x,
        y: pt.y,
        z: pt.z,
        visibility: pt.visibility ?? results.poseLandmarks[i]?.visibility ?? 1,
      }));
      const pose2D = results.poseLandmarks.map((pt) => ({
        x: pt.x,
        y: pt.y,
        z: pt.z,
        visibility: pt.visibility ?? 1,
      }));

      riggedPose = Kalidokit.Pose.solve(pose3D, pose2D, {
        runtime: "mediapipe",
        imageSize: videoSize,
        enableLegs: true,
      });

      if (riggedPose) {
        this._applyPose(vrm, isVrm0, vrmScene.restHipsY, riggedPose, mirror);
      }
    }

    // 3. Hand & Finger Tracking (Kalidokit.Hand.solve)
    // In Kalidokit's mirrored coordinate convention, raw camera "rightHandLandmarks"
    // map to the avatar's Left hand (screen right), and "leftHandLandmarks" map to
    // the avatar's Right hand (screen left).
    if (results.rightHandLandmarks?.length >= 21) {
      const solved = Kalidokit.Hand.solve(results.rightHandLandmarks, "Left");
      if (solved) {
        this._applyHand(vrm, isVrm0, solved, "Left", riggedPose, mirror);
      }
    }
    if (results.leftHandLandmarks?.length >= 21) {
      const solved = Kalidokit.Hand.solve(results.leftHandLandmarks, "Right");
      if (solved) {
        this._applyHand(vrm, isVrm0, solved, "Right", riggedPose, mirror);
      }
    }
  }

  _applyFace(vrm, isVrm0, riggedFace, mirror) {
    const headRot = mirror ? riggedFace.head : reflectRotation(riggedFace.head);
    // Split head rotation cleanly between neck and head bones for lifelike motion
    this._rigRotation(vrm, isVrm0, VRMHumanBoneName.Neck, headRot, 0.45, 0.7);
    this._rigRotation(vrm, isVrm0, VRMHumanBoneName.Head, headRot, 0.55, 0.7);

    const manager = vrm.expressionManager;
    if (manager) {
      // Kalidokit eye.l / eye.r: 1 = open, 0 = closed.
      // VRM blink blendshapes: 0 = open, 1 = closed.
      const stabilized = Kalidokit.Face.stabilizeBlink(
        {
          l: clamp(1 - riggedFace.eye.l, 0, 1),
          r: clamp(1 - riggedFace.eye.r, 0, 1),
        },
        riggedFace.head.y
      );

      const targetBlinkL = mirror ? stabilized.l : stabilized.r;
      const targetBlinkR = mirror ? stabilized.r : stabilized.l;

      this.blinkLeft = lerp(this.blinkLeft, targetBlinkL, this._alpha(0.85));
      this.blinkRight = lerp(this.blinkRight, targetBlinkR, this._alpha(0.85));

      const hasSeparateBlinks =
        manager.getExpression(VRMExpressionPresetName.BlinkLeft) &&
        manager.getExpression(VRMExpressionPresetName.BlinkRight);

      if (hasSeparateBlinks) {
        manager.setValue(VRMExpressionPresetName.BlinkLeft, this.blinkLeft);
        manager.setValue(VRMExpressionPresetName.BlinkRight, this.blinkRight);
      } else {
        manager.setValue(
          VRMExpressionPresetName.Blink,
          (this.blinkLeft + this.blinkRight) * 0.5
        );
      }

      // Mouth vowel blendshapes (A, E, I, O, U -> VRM 1.0 aa, ee, ih, oh, ou)
      const mouth = riggedFace.mouth.shape;
      this._setExpression(vrm, VRMExpressionPresetName.Aa, mouth.A, 0.85);
      this._setExpression(vrm, VRMExpressionPresetName.Ee, mouth.E, 0.85);
      this._setExpression(vrm, VRMExpressionPresetName.Ih, mouth.I, 0.85);
      this._setExpression(vrm, VRMExpressionPresetName.Oh, mouth.O, 0.85);
      this._setExpression(vrm, VRMExpressionPresetName.Ou, mouth.U, 0.85);

      // Subtle happy/smile expression derived from mouth width (x) and brow raise
      const smileTarget = clamp((riggedFace.mouth.x - 0.15) * 0.9, 0, 0.7);
      this._setExpression(vrm, VRMExpressionPresetName.Happy, smileTarget, 0.5);
    }

    // Eye pupil gaze via VRMLookAt (clamped to natural degree range)
    if (vrm.lookAt && riggedFace.pupil) {
      const px = Number.isFinite(riggedFace.pupil.x)
        ? clamp(riggedFace.pupil.x, -1, 1)
        : 0;
      const py = Number.isFinite(riggedFace.pupil.y)
        ? clamp(riggedFace.pupil.y, -1, 1)
        : 0;
      const targetYaw = (mirror ? 1 : -1) * px * 24;
      const targetPitch = py * 18;
      this.lookYaw = lerp(this.lookYaw, targetYaw, this._alpha(0.55));
      this.lookPitch = lerp(this.lookPitch, targetPitch, this._alpha(0.55));
      vrm.lookAt.yaw = this.lookYaw;
      vrm.lookAt.pitch = this.lookPitch;
    }
  }

  _applyPose(vrm, isVrm0, restHipsY, riggedPose, mirror) {
    const hipsRot = mirror
      ? riggedPose.Hips.rotation
      : reflectRotation(riggedPose.Hips.rotation);
    const spineRot = mirror ? riggedPose.Spine : reflectRotation(riggedPose.Spine);

    this._rigRotation(vrm, isVrm0, VRMHumanBoneName.Hips, hipsRot, 0.7, 0.65);

    const hipsPosX = (mirror ? 1 : -1) * riggedPose.Hips.position.x;
    this._rigPosition(
      vrm,
      isVrm0,
      VRMHumanBoneName.Hips,
      {
        x: clamp(hipsPosX * 0.7, -0.65, 0.65),
        y: restHipsY + clamp(riggedPose.Hips.position.y * 0.3, -0.2, 0.2),
        z: clamp(-riggedPose.Hips.position.z * 0.5, -0.6, 0.6),
      },
      0.22
    );

    this._rigRotation(vrm, isVrm0, VRMHumanBoneName.Spine, spineRot, 0.45, 0.65);
    this._rigRotation(vrm, isVrm0, VRMHumanBoneName.Chest, spineRot, 0.25, 0.65);

    if (mirror) {
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.RightUpperArm, riggedPose.RightUpperArm, 1, 0.75);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.RightLowerArm, riggedPose.RightLowerArm, 1, 0.75);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.LeftUpperArm, riggedPose.LeftUpperArm, 1, 0.75);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.LeftLowerArm, riggedPose.LeftLowerArm, 1, 0.75);

      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.RightUpperLeg, riggedPose.RightUpperLeg, 1, 0.65);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.RightLowerLeg, riggedPose.RightLowerLeg, 1, 0.65);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.LeftUpperLeg, riggedPose.LeftUpperLeg, 1, 0.65);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.LeftLowerLeg, riggedPose.LeftLowerLeg, 1, 0.65);
    } else {
      // Unmirrored: swap left/right limbs and reflect Y/Z axes
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.LeftUpperArm, reflectRotation(riggedPose.RightUpperArm), 1, 0.75);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.LeftLowerArm, reflectRotation(riggedPose.RightLowerArm), 1, 0.75);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.RightUpperArm, reflectRotation(riggedPose.LeftUpperArm), 1, 0.75);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.RightLowerArm, reflectRotation(riggedPose.LeftLowerArm), 1, 0.75);

      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.LeftUpperLeg, reflectRotation(riggedPose.RightUpperLeg), 1, 0.65);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.LeftLowerLeg, reflectRotation(riggedPose.RightLowerLeg), 1, 0.65);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.RightUpperLeg, reflectRotation(riggedPose.LeftUpperLeg), 1, 0.65);
      this._rigRotation(vrm, isVrm0, VRMHumanBoneName.RightLowerLeg, reflectRotation(riggedPose.LeftLowerLeg), 1, 0.65);
    }
  }

  _applyHand(vrm, isVrm0, riggedHand, solvedSide, riggedPose, mirror) {
    // Determine target avatar side
    const targetSide = mirror
      ? solvedSide
      : solvedSide === "Left"
        ? "Right"
        : "Left";

    const wristKey = `${solvedSide}Wrist`;
    const poseHandKey = `${solvedSide}Hand`;
    const poseZ = riggedPose?.[poseHandKey]?.z ?? riggedHand[wristKey]?.z ?? 0;

    let wristRot = {
      x: riggedHand[wristKey]?.x ?? 0,
      y: riggedHand[wristKey]?.y ?? 0,
      z: poseZ,
    };
    if (!mirror) {
      wristRot = reflectRotation(wristRot);
    }

    this._rigRotation(
      vrm,
      isVrm0,
      VRMHumanBoneName[`${targetSide}Hand`],
      wristRot,
      1,
      0.8
    );

    for (const [kalidoSuffix, vrmSuffix] of FINGER_BONES) {
      const rawRot = riggedHand[`${solvedSide}${kalidoSuffix}`];
      if (!rawRot) continue;
      const finalRot = mirror ? rawRot : reflectRotation(rawRot);
      const boneName = VRMHumanBoneName[`${targetSide}${vrmSuffix}`];
      if (boneName) {
        this._rigRotation(vrm, isVrm0, boneName, finalRot, 1, 0.85);
      }
    }
  }

  resetExpressions(vrm) {
    if (!vrm?.expressionManager) return;
    const presets = [
      VRMExpressionPresetName.Aa,
      VRMExpressionPresetName.Ee,
      VRMExpressionPresetName.Ih,
      VRMExpressionPresetName.Oh,
      VRMExpressionPresetName.Ou,
      VRMExpressionPresetName.Blink,
      VRMExpressionPresetName.BlinkLeft,
      VRMExpressionPresetName.BlinkRight,
      VRMExpressionPresetName.Happy,
    ];
    for (const p of presets) {
      vrm.expressionManager.setValue(p, 0);
    }
    if (vrm.lookAt) {
      vrm.lookAt.yaw = 0;
      vrm.lookAt.pitch = 0;
    }
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.blinkLeft = 0;
    this.blinkRight = 0;
  }
}
