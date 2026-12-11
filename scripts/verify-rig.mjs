// Headless geometric verification of the landmark -> VRM retargeting.
// Usage: node scripts/verify-rig.mjs
import { createServer } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Minimal browser stubs so GLTFLoader can parse textures without a DOM.
globalThis.self = globalThis;
globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });

const server = await createServer({
  root,
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "error",
  ssr: { noExternal: ["kalidokit"] },
});

let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${extra}`);
  if (!ok) failures++;
};

try {
  const THREE = await server.ssrLoadModule("three");
  const { GLTFLoader } = await server.ssrLoadModule("three/examples/jsm/loaders/GLTFLoader.js");
  const { VRMLoaderPlugin, VRMUtils, VRMHumanBoneName: B } = await server.ssrLoadModule("@pixiv/three-vrm");
  const { VRMRig } = await server.ssrLoadModule("/src/vrmRig.js");

  const file = process.argv[2] || path.join(root, "public/models/Seed-san.vrm");
  const buf = fs.readFileSync(file);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const loader = new GLTFLoader();
  loader.register((p) => new VRMLoaderPlugin(p));
  const gltf = await new Promise((res, rej) => loader.parse(ab, "", res, rej));
  const vrm = gltf.userData.vrm;
  VRMUtils.rotateVRM0(vrm);
  console.log("Loaded VRM metaVersion:", vrm.meta?.metaVersion);

  const scene = { currentVrm: vrm };
  const rig = new VRMRig();

  // ---- synthetic MediaPipe pose (world coords: x right-in-image, y down, z away)
  const base = () => {
    const L = Array.from({ length: 33 }, () => ({ x: 0, y: -0.7, z: 0, visibility: 0.99 }));
    const set = (i, x, y, z) => (L[i] = { x, y, z, visibility: 0.99 });
    set(11, 0.19, -0.5, 0); set(12, -0.19, -0.5, 0);
    set(13, 0.2, -0.2, 0); set(14, -0.2, -0.2, 0);
    set(15, 0.2, 0.05, 0); set(16, -0.2, 0.05, 0);
    for (const s of [1, -1]) {
      const o = s === 1 ? 0 : 1;
      set(17 + o, s * 0.2, 0.12, 0); set(19 + o, s * 0.2, 0.13, 0); set(21 + o, s * 0.2, 0.1, 0);
    }
    set(23, 0.1, 0, 0); set(24, -0.1, 0, 0);
    set(25, 0.1, 0.4, 0); set(26, -0.1, 0.4, 0);
    set(27, 0.1, 0.8, 0); set(28, -0.1, 0.8, 0);
    set(31, 0.1, 0.85, -0.1); set(32, -0.1, 0.85, -0.1);
    return L;
  };

  const settle = (results, frames = 240) => {
    rig.applyTrackingResults(scene, results);
    for (let i = 0; i < frames; i++) rig.update(scene, 1 / 30);
    vrm.scene.updateMatrixWorld(true);
  };
  const wp = (n) => vrm.humanoid.getNormalizedBoneNode(n).getWorldPosition(new THREE.Vector3());
  const dirOf = (a, b) => wp(b).sub(wp(a)).normalize();
  const near = (d, e, tol = 0.12) => d.distanceTo(new THREE.Vector3(...e).normalize()) < tol;
  const fmt = (v) => `(${v.x.toFixed(2)}, ${v.y.toFixed(2)}, ${v.z.toFixed(2)})`;

  const mk = (pose) => ({ poseWorldLandmarks: pose, poseLandmarks: pose.map((p) => ({ x: 0.5 + p.x * 0.3, y: 0.5 + p.y * 0.3, z: 0, visibility: 1 })), faceLandmarks: null });

  // 1) mirror: user's LEFT arm straight up -> avatar RIGHT arm up
  rig.mirrorMode = true;
  let pose = base();
  pose[13] = { x: 0.19, y: -0.8, z: 0, visibility: 0.99 };
  pose[15] = { x: 0.19, y: -1.05, z: 0, visibility: 0.99 };
  settle(mk(pose));
  let d = dirOf(B.RightUpperArm, B.RightLowerArm);
  check("mirror: user-left arm up -> avatar RIGHT upper arm up", near(d, [0, 1, 0]), fmt(d));
  d = dirOf(B.RightLowerArm, B.RightHand);
  check("mirror: avatar RIGHT forearm up", near(d, [0, 1, 0]), fmt(d));
  d = dirOf(B.LeftUpperArm, B.LeftLowerArm);
  check("mirror: avatar LEFT arm stays down", near(d, [0, -1, 0]), fmt(d));
  check("mirror: raised arm is on screen-left (-X)", wp(B.RightHand).x < 0 && wp(B.LeftHand).x > 0);

  // 2) mirror: user's left arm forward toward camera (z negative) -> avatar right arm toward camera (+Z)
  pose = base();
  pose[13] = { x: 0.19, y: -0.5, z: -0.3, visibility: 0.99 };
  pose[15] = { x: 0.19, y: -0.5, z: -0.6, visibility: 0.99 };
  settle(mk(pose));
  d = dirOf(B.RightUpperArm, B.RightLowerArm);
  check("mirror: arm toward camera -> avatar arm +Z", near(d, [0, 0, 1]), fmt(d));

  // 3) puppet mode: user's left arm out to the side -> avatar LEFT arm toward +X
  rig.mirrorMode = false;
  pose = base();
  pose[13] = { x: 0.5, y: -0.5, z: 0, visibility: 0.99 };
  pose[15] = { x: 0.8, y: -0.5, z: 0, visibility: 0.99 };
  settle(mk(pose));
  d = dirOf(B.LeftUpperArm, B.LeftLowerArm);
  check("puppet: user-left arm out -> avatar LEFT arm +X", near(d, [1, 0, 0]), fmt(d));
  d = dirOf(B.LeftLowerArm, B.LeftHand);
  check("puppet: avatar LEFT forearm +X", near(d, [1, 0, 0]), fmt(d));

  // 4) puppet: user's left arm raised -> avatar LEFT arm up
  pose = base();
  pose[13] = { x: 0.19, y: -0.8, z: 0, visibility: 0.99 };
  pose[15] = { x: 0.19, y: -1.05, z: 0, visibility: 0.99 };
  settle(mk(pose));
  d = dirOf(B.LeftUpperArm, B.LeftLowerArm);
  check("puppet: user-left arm up -> avatar LEFT arm up", near(d, [0, 1, 0]), fmt(d));

  // 5) legs: user's left knee raised forward (mirror=false)
  pose = base();
  pose[25] = { x: 0.1, y: 0.2, z: -0.4, visibility: 0.99 };
  pose[27] = { x: 0.1, y: 0.6, z: -0.4, visibility: 0.99 };
  settle(mk(pose));
  d = dirOf(B.LeftUpperLeg, B.LeftLowerLeg);
  check("puppet: raised knee -> avatar LEFT thigh forward(+Z)", d.z > 0.7, fmt(d));

  // 6) torso yaw: shoulders twisted (user's left shoulder toward camera)
  rig.mirrorMode = false;
  pose = base();
  pose[11] = { x: 0.14, y: -0.5, z: -0.13, visibility: 0.99 };
  pose[12] = { x: -0.14, y: -0.5, z: 0.13, visibility: 0.99 };
  settle(mk(pose));
  const sdir = wp(B.LeftUpperArm).sub(wp(B.RightUpperArm)).normalize();
  check("puppet: torso twist moves avatar left shoulder toward camera", sdir.z > 0.3, fmt(sdir));

  // 7) fingers + hand: curl index finger, straight others (puppet, avatar-left)
  rig.mirrorMode = false;
  pose = base();
  const hand = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
  const H = (i, x, y, z) => (hand[i] = { x, y, z });
  // hand points up (-y), palm facing camera, index side toward +x (user's left hand, palm to camera)
  H(0, 0, 0.05, 0);
  H(5, 0.02, -0.02, 0); H(6, 0.02, -0.05, 0); H(7, 0.02, -0.075, 0); H(8, 0.02, -0.095, 0);
  H(9, 0.005, -0.025, 0); H(10, 0.005, -0.06, 0); H(11, 0.005, -0.085, 0); H(12, 0.005, -0.11, 0);
  H(13, -0.01, -0.02, 0); H(14, -0.01, -0.05, 0); H(15, -0.01, -0.075, 0); H(16, -0.01, -0.095, 0);
  H(17, -0.025, -0.015, 0); H(18, -0.025, -0.04, 0); H(19, -0.025, -0.06, 0); H(20, -0.025, -0.075, 0);
  H(1, 0.02, 0.03, 0); H(2, 0.035, 0.015, 0); H(3, 0.045, 0.0, 0); H(4, 0.055, -0.01, 0);
  // curl index: bend toward the camera (-z)
  H(6, 0.02, -0.05, 0); H(7, 0.02, -0.05, -0.03); H(8, 0.02, -0.03, -0.045);
  const res = mk(pose);
  res.leftHandWorld = hand;
  res.leftHandLandmarks = hand.map((p) => ({ x: 0.5, y: 0.5, z: 0 }));
  settle(res);
  const midD = dirOf(B.LeftMiddleProximal, B.LeftMiddleDistal);
  check("puppet: straight middle finger points up with the hand", midD.y > 0.8, fmt(midD));
  const idxSeg1 = dirOf(B.LeftIndexIntermediate, B.LeftIndexDistal);
  check("puppet: curled index segment bends toward +Z (camera)", idxSeg1.z > 0.5, fmt(idxSeg1));

  // 8) head yaw from face geometry + blendshape expressions
  const { VRMExpressionPresetName: E } = await server.ssrLoadModule("@pixiv/three-vrm");
  const face = () => {
    const f = Array.from({ length: 468 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
    f[10] = { x: 0.5, y: 0.3, z: 0 }; f[152] = { x: 0.5, y: 0.7, z: 0 };
    f[33] = { x: 0.42, y: 0.45, z: 0.05 }; f[263] = { x: 0.58, y: 0.45, z: -0.05 };
    return f;
  };
  const cats = (o) => Object.entries(o).map(([categoryName, score]) => ({ categoryName, score }));
  const headFwd = () => {
    const r = rig.rest.get(B.Head);
    const delta = r.node.getWorldQuaternion(new THREE.Quaternion()).multiply(r.q0w.clone().invert());
    return new THREE.Vector3(0, 0, 1).applyQuaternion(delta); // rotation relative to rest, avatar faces +Z
  };

  for (const mirror of [false, true]) {
    rig.mirrorMode = mirror;
    const r = mk(base());
    r.faceLandmarks = face();
    r.imageSize = { width: 640, height: 480 };
    r.faceBlendshapes = cats({ eyeBlinkLeft: 1, eyeBlinkRight: 0, jawOpen: 0.7, mouthSmileLeft: 0, mouthSmileRight: 0 });
    settle(r);
    const f = headFwd();
    // user turned to THEIR right: puppet -> avatar's right (-X); mirror -> reflection turns to screen-left too? (reflected: +X)
    check(`${mirror ? "mirror" : "puppet"}: head turn direction`, mirror ? f.x > 0.2 : f.x < -0.2, fmt(f));
    const mgr = vrm.expressionManager;
    const left = mgr.getValue(E.BlinkLeft), right = mgr.getValue(E.BlinkRight);
    check(`${mirror ? "mirror" : "puppet"}: blink side`, mirror ? right > 0.9 && left < 0.1 : left > 0.9 && right < 0.1, `L=${left.toFixed(2)} R=${right.toFixed(2)}`);
    check(`${mirror ? "mirror" : "puppet"}: jawOpen drives aa`, mgr.getValue(E.Aa) > 0.8, `aa=${mgr.getValue(E.Aa).toFixed(2)}`);
  }

  console.log(failures ? `\n${failures} CHECK(S) FAILED` : "\nALL GEOMETRY CHECKS PASSED");
  process.exitCode = failures ? 1 : 0;
} finally {
  await server.close();
}
