import * as THREE from "three";
import * as Kalidokit from "kalidokit";
import {
  VRMHumanBoneName as B,
  VRMExpressionPresetName as E,
} from "@pixiv/three-vrm";

/**
 * Precise landmark -> VRM retargeting.
 *
 * Instead of converting landmarks to Euler angles (which depend on each model's
 * local axes), every bone is aimed in WORLD space at the direction measured by
 * MediaPipe (pose world landmarks, hand world landmarks, face transform). The
 * bone's local rotation is then derived from its parent's current world
 * rotation, so it works identically for VRM 0.x and VRM 1.0 models and for
 * Mirror / non-mirror modes.
 *
 * World/scene convention: avatar faces +Z (towards the camera), up is +Y and
 * the avatar's LEFT side is +X.
 *   mirror mode   : scene = (-x, -y, -z) of MediaPipe image space (reflection)
 *   puppet mode   : scene = ( x, -y, -z) of MediaPipe image space (rotation)
 */

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const remap = (v, lo, hi) => clamp((v - lo) / (hi - lo), 0, 1);
const STALE_SECONDS = 0.4;
const WORLD_UP = new THREE.Vector3(0, 1, 0);

const FINGERS = {
  Thumb: [
    ["ThumbMetacarpal", 1, 2],
    ["ThumbProximal", 2, 3],
    ["ThumbDistal", 3, 4],
  ],
  Index: [
    ["IndexProximal", 5, 6],
    ["IndexIntermediate", 6, 7],
    ["IndexDistal", 7, 8],
  ],
  Middle: [
    ["MiddleProximal", 9, 10],
    ["MiddleIntermediate", 10, 11],
    ["MiddleDistal", 11, 12],
  ],
  Ring: [
    ["RingProximal", 13, 14],
    ["RingIntermediate", 14, 15],
    ["RingDistal", 15, 16],
  ],
  Little: [
    ["LittleProximal", 17, 18],
    ["LittleIntermediate", 18, 19],
    ["LittleDistal", 19, 20],
  ],
};

// scratch objects (no per-frame allocations in the hot bone loop)
const _m4 = new THREE.Matrix4();
const _fx = new THREE.Vector3();
const _fy = new THREE.Vector3();
const _fz = new THREE.Vector3();
const _pq = new THREE.Quaternion();
const _lq = new THREE.Quaternion();
const _id = new THREE.Quaternion();

/** Orientation whose +Y is `up` and whose +X is `side` (orthogonalised). */
export function quatYX(up, side, out = new THREE.Quaternion()) {
  _fy.copy(up);
  if (_fy.lengthSq() < 1e-10) return null;
  _fy.normalize();
  _fx.copy(side).addScaledVector(_fy, -side.dot(_fy));
  if (_fx.lengthSq() < 1e-8) return null;
  _fx.normalize();
  _fz.crossVectors(_fx, _fy);
  _m4.makeBasis(_fx, _fy, _fz);
  return out.setFromRotationMatrix(_m4);
}

/** Orientation whose +Z is `fwd` and whose +X is `side` (orthogonalised). */
export function quatZX(fwd, side, out = new THREE.Quaternion()) {
  _fz.copy(fwd);
  if (_fz.lengthSq() < 1e-10) return null;
  _fz.normalize();
  _fx.copy(side).addScaledVector(_fz, -side.dot(_fz));
  // reject near-parallel (unstable) frames
  if (_fx.lengthSq() < 0.02 * side.lengthSq() || _fx.lengthSq() < 1e-10) {
    return null;
  }
  _fx.normalize();
  _fy.crossVectors(_fz, _fx);
  _m4.makeBasis(_fx, _fy, _fz);
  return out.setFromRotationMatrix(_m4);
}

/** Reflect / rotate a rotation by 180deg about X: (x,y,z,w) -> (x,-y,-z,w). */
function flipYZ(q) {
  return new THREE.Quaternion(q.x, -q.y, -q.z, q.w);
}

export class VRMRig {
  constructor() {
    this.mirrorMode = true;
    // smoothing in [0, 0.9]: 0 = raw/snappy, higher = steadier
    this.smoothing = 0.45;

    this.vrm = null;
    this.rest = new Map();
    this.order = [];
    this.tracked = new Map(); // boneName -> { q: world quaternion, t }
    this.hipsOffset = new THREE.Vector3();
    this.hipsOffsetTarget = new THREE.Vector3();
    this.hipsTrackedAt = -1;
    this.torsoF = null;
    this.torsoFAt = -1;
    this.convErr = [0, 0, 0, 0];

    this.exprTarget = { t: -1 };
    this.expr = this._zeroExpr();
    this._snap = false;
  }

  _zeroExpr() {
    return {
      blinkL: 0, blinkR: 0, aa: 0, ee: 0, ih: 0, oh: 0, ou: 0, happy: 0,
      yaw: 0, pitch: 0,
    };
  }

  // ------------------------------------------------------------------ bind
  _bind(vrm) {
    this.vrm = vrm;
    this.rest = new Map();
    this.tracked.clear();
    this.expr = this._zeroExpr();
    this.exprTarget = { t: -1 };
    this.hipsOffset.set(0, 0, 0);

    const h = vrm.humanoid;
    h.resetNormalizedPose();
    vrm.scene.updateMatrixWorld(true);

    for (const name of Object.values(B)) {
      const node = h.getNormalizedBoneNode(name);
      if (!node) continue;
      let depth = 0;
      for (let p = node.parent; p; p = p.parent) depth++;
      this.rest.set(name, {
        name,
        node,
        depth,
        q0w: node.getWorldQuaternion(new THREE.Quaternion()),
        wpos: node.getWorldPosition(new THREE.Vector3()),
        pos0: node.position.clone(),
        restDir: null,
        restFrameInv: null,
      });
    }
    this.order = [...this.rest.values()].sort((a, b) => a.depth - b.depth);

    const dir = (from, to) => {
      const a = this.rest.get(from);
      const b = this.rest.get(to);
      if (!a || !b) return null;
      const d = b.wpos.clone().sub(a.wpos);
      return d.lengthSq() > 1e-10 ? d.normalize() : null;
    };
    const setDir = (name, child) => {
      const r = this.rest.get(name);
      if (r) r.restDir = dir(name, child);
    };

    this.handRestSide = {};
    for (const side of ["Left", "Right"]) {
      const n = (p) => B[side + p];
      setDir(n("UpperArm"), n("LowerArm"));
      setDir(n("LowerArm"), n("Hand"));
      setDir(n("UpperLeg"), n("LowerLeg"));
      setDir(n("LowerLeg"), n("Foot"));
      setDir(n("Foot"), n("Toes"));

      // hand frame: forward = wrist -> middle knuckle, side = index - little
      const hand = this.rest.get(n("Hand"));
      const fwd = dir(n("Hand"), n("MiddleProximal"));
      const idx = this.rest.get(n("IndexProximal"));
      const lit = this.rest.get(n("LittleProximal"));
      if (hand && fwd && idx && lit) {
        hand.restDir = fwd;
        this.handRestSide[side] = idx.wpos.clone().sub(lit.wpos);
        const qr = quatZX(fwd, this.handRestSide[side]);
        if (qr) hand.restFrameInv = qr.clone().invert();
      }

      for (const [finger, segs] of Object.entries(FINGERS)) {
        segs.forEach(([suffix], i) => {
          const name = n(suffix);
          const r = this.rest.get(name);
          if (!r) return;
          const next = segs[i + 1] ? n(segs[i + 1][0]) : null;
          if (next && this.rest.get(next)) {
            r.restDir = dir(name, next);
          } else if (i > 0) {
            r.restDir = dir(n(segs[i - 1][0]), name);
          }
          if (r.restDir && this.handRestSide[side]) {
            const qr = quatZX(r.restDir, this.handRestSide[side]);
            if (qr) r.restFrameInv = qr.clone().invert();
          }
        });
      }
    }

    const manager = vrm.expressionManager;
    this.hasSplitBlink = Boolean(
      manager?.getExpression(E.BlinkLeft) && manager?.getExpression(E.BlinkRight)
    );
    this._snap = true;
  }

  // -------------------------------------------------------- target helpers
  _setWorld(name, F, now) {
    const r = this.rest.get(name);
    if (!r || !F) return;
    this.tracked.set(name, {
      q: new THREE.Quaternion().copy(F).multiply(r.q0w),
      t: now,
    });
  }

  _aim(name, dir, now) {
    const r = this.rest.get(name);
    if (!r || !r.restDir || dir.lengthSq() < 1e-10) return;
    const q = new THREE.Quaternion().setFromUnitVectors(
      r.restDir,
      dir.clone().normalize()
    );
    this.tracked.set(name, { q: q.multiply(r.q0w), t: now });
  }

  /** Aim a bone while keeping its roll consistent with the hand's side axis. */
  _aimFramed(name, dir, handSide, now) {
    const r = this.rest.get(name);
    if (!r || !r.restDir) return;
    const qt = r.restFrameInv ? quatZX(dir, handSide) : null;
    if (qt) {
      const q = qt.multiply(r.restFrameInv).multiply(r.q0w);
      this.tracked.set(name, { q, t: now });
    } else {
      this._aim(name, dir, now);
    }
  }

  // ------------------------------------------------------------- tracking
  applyTrackingResults(vrmScene, results) {
    const vrm = vrmScene.currentVrm;
    if (!vrm) return;
    if (this.vrm !== vrm) this._bind(vrm);
    const now = performance.now() / 1000;
    this._applyBody(results, now);
    this._applyFace(results, now);
  }

  _applyBody(results, now) {
    const pw = results.poseWorldLandmarks;
    const p2 = results.poseLandmarks;
    if (!pw || pw.length < 33) return;

    const m = this.mirrorMode;
    const sx = m ? -1 : 1;
    const P = (i) => new THREE.Vector3(sx * pw[i].x, -pw[i].y, -pw[i].z);
    const vis = (i) => pw[i].visibility ?? p2?.[i]?.visibility ?? 1;
    // user-landmark index for an AVATAR side (odd = user's left, even = right)
    const ix = (base, side) => ((side === "Left") === m ? base + 1 : base);

    // ----- torso, hips, spine
    if (vis(11) > 0.5 && vis(12) > 0.5) {
      const lSh = P(ix(11, "Left"));
      const rSh = P(ix(11, "Right"));
      const shSide = lSh.clone().sub(rSh);
      const hipsOK = vis(23) > 0.4 && vis(24) > 0.4;

      let spineUp = WORLD_UP.clone();
      let hipsF = null;
      if (hipsOK) {
        const lHp = P(ix(23, "Left"));
        const rHp = P(ix(23, "Right"));
        spineUp = lSh.clone().add(rSh).sub(lHp).sub(rHp).multiplyScalar(0.5);
        const hipUp = WORLD_UP.clone()
          .lerp(spineUp.clone().normalize(), 0.3)
          .normalize();
        hipsF = quatYX(hipUp, lHp.clone().sub(rHp));
      }
      const torsoF = quatYX(spineUp, shSide);
      if (!hipsF && torsoF) {
        hipsF = new THREE.Quaternion().slerp(torsoF, 0.35);
      }
      if (torsoF && hipsF) {
        const hasUpper = this.rest.has(B.UpperChest);
        const mix = (t) => hipsF.clone().slerp(torsoF, t);
        this._setWorld(B.Hips, hipsF, now);
        this._setWorld(B.Spine, mix(hasUpper ? 0.35 : 0.45), now);
        this._setWorld(B.Chest, mix(hasUpper ? 0.7 : 1.0), now);
        this._setWorld(B.UpperChest, torsoF, now);
        this.torsoF = torsoF.clone();
        this.torsoFAt = now;
      }

      // lateral body position from the 2D hip centre
      if (hipsOK && p2) {
        const cx = (p2[23].x + p2[24].x) / 2;
        this.hipsOffsetTarget.set(sx * (cx - 0.5) * 1.0, 0, 0);
        this.hipsTrackedAt = now;
      }
    }

    // ----- arms, hands, fingers, legs
    for (const side of ["Left", "Right"]) {
      const n = (p) => B[side + p];
      const sh = ix(11, side);
      const el = ix(13, side);
      const wr = ix(15, side);

      let forearmDir = null;
      if (vis(sh) > 0.4 && vis(el) > 0.4) {
        this._aim(n("UpperArm"), P(el).sub(P(sh)), now);
      }
      if (vis(el) > 0.4 && vis(wr) > 0.4) {
        forearmDir = P(wr).sub(P(el));
        this._aim(n("LowerArm"), forearmDir, now);
      }

      // hand frame: precise hand model if available, else pose wrist/index/pinky
      const userSide = (side === "Left") === m ? "Right" : "Left";
      const hw = userSide === "Left" ? results.leftHandWorld : results.rightHandWorld;
      const handName = n("Hand");
      const handRest = this.rest.get(handName);
      let handSide = null;

      if (hw && hw.length >= 21) {
        const HP = (i) => new THREE.Vector3(sx * hw[i].x, -hw[i].y, -hw[i].z);
        const fwd = HP(9).sub(HP(0));
        handSide = HP(5).sub(HP(17));
        const qt = handRest?.restFrameInv ? quatZX(fwd, handSide) : null;
        if (qt) {
          this.tracked.set(handName, {
            q: qt.multiply(handRest.restFrameInv).multiply(handRest.q0w),
            t: now,
          });
        }
        for (const [finger, segs] of Object.entries(FINGERS)) {
          for (const [suffix, a, b] of segs) {
            this._aimFramed(n(suffix), HP(b).sub(HP(a)), handSide, now);
          }
        }
      } else if (vis(wr) > 0.5 && vis(ix(19, side)) > 0.5 && vis(ix(17, side)) > 0.5) {
        const w = P(wr);
        const idx = P(ix(19, side));
        const pnk = P(ix(17, side));
        const fwd = idx.clone().add(pnk).multiplyScalar(0.5).sub(w);
        const qt = handRest?.restFrameInv ? quatZX(fwd, idx.clone().sub(pnk)) : null;
        if (qt) {
          this.tracked.set(handName, {
            q: qt.multiply(handRest.restFrameInv).multiply(handRest.q0w),
            t: now,
          });
        }
      }

      // legs (only when MediaPipe actually sees them)
      const hp = ix(23, side);
      const kn = ix(25, side);
      const an = ix(27, side);
      if (vis(hp) > 0.5 && vis(kn) > 0.5) {
        this._aim(n("UpperLeg"), P(kn).sub(P(hp)), now);
      }
      if (vis(kn) > 0.5 && vis(an) > 0.5) {
        this._aim(n("LowerLeg"), P(an).sub(P(kn)), now);
      }
      if (vis(an) > 0.5 && vis(ix(31, side)) > 0.5) {
        this._aim(n("Foot"), P(ix(31, side)).sub(P(an)), now);
      }
    }
  }

  _applyFace(results, now) {
    const lm = results.faceLandmarks;
    if (!lm || lm.length < 468) return;
    const m = this.mirrorMode;
    const sx = m ? -1 : 1;
    const W = results.imageSize?.width ?? 640;
    const H = results.imageSize?.height ?? 480;

    // ----- head orientation
    const Fp = (i) => new THREE.Vector3(sx * lm[i].x * W, -lm[i].y * H, -lm[i].z * W);
    // 33 = user's right eye outer corner, 263 = user's left eye outer corner
    const eyeL = m ? 33 : 263;
    const eyeR = m ? 263 : 33;
    const qGeo = quatYX(Fp(10).sub(Fp(152)), Fp(eyeL).sub(Fp(eyeR)));

    let qHead = qGeo;
    if (results.faceMatrix && results.faceMatrix.length >= 16) {
      const q = new THREE.Quaternion();
      new THREE.Matrix4().fromArray(results.faceMatrix).decompose(
        new THREE.Vector3(), q, new THREE.Vector3()
      );
      q.normalize();
      const qi = q.clone().invert();
      // The matrix' axis convention is auto-calibrated against the landmark
      // geometry: keep whichever interpretation agrees best over time.
      const cands = [q, qi, flipYZ(q), flipYZ(qi)].map((c) => (m ? flipYZ(c) : c));
      if (qGeo) {
        cands.forEach((c, i) => {
          this.convErr[i] = this.convErr[i] * 0.97 + c.angleTo(qGeo) * 0.03;
        });
      }
      let best = 0;
      for (let i = 1; i < 4; i++) if (this.convErr[i] < this.convErr[best]) best = i;
      qHead = cands[best];
    }

    if (qHead) {
      this._setWorld(B.Head, qHead, now);
      const base = this.torsoF && now - this.torsoFAt < STALE_SECONDS ? this.torsoF : _id;
      this._setWorld(B.Neck, base.clone().slerp(qHead, 0.55), now);
    }

    // ----- expressions
    const t = { t: now, blinkL: 0, blinkR: 0, aa: 0, ee: 0, ih: 0, oh: 0, ou: 0, happy: 0, yaw: 0, pitch: 0 };
    const cats = results.faceBlendshapes;
    if (cats && cats.length) {
      const g = {};
      for (const c of cats) g[c.categoryName] = c.score;
      const v = (k) => g[k] ?? 0;
      // avatar's left eye = user's right eye in mirror mode
      const blinkUserL = remap(v("eyeBlinkLeft"), 0.2, 0.7);
      const blinkUserR = remap(v("eyeBlinkRight"), 0.2, 0.7);
      t.blinkL = m ? blinkUserR : blinkUserL;
      t.blinkR = m ? blinkUserL : blinkUserR;

      const jaw = v("jawOpen");
      const funnel = v("mouthFunnel");
      const pucker = v("mouthPucker");
      const smile = (v("mouthSmileLeft") + v("mouthSmileRight")) / 2;
      const stretch = (v("mouthStretchLeft") + v("mouthStretchRight")) / 2;
      const round = Math.max(funnel, pucker);
      t.aa = remap(jaw, 0.06, 0.6) * (1 - 0.5 * round);
      t.oh = remap(funnel, 0.1, 0.6) * (0.4 + 0.6 * remap(jaw, 0, 0.3));
      t.ou = remap(pucker, 0.1, 0.7) * (1 - 0.5 * remap(jaw, 0.2, 0.6));
      t.ee = remap(smile + 0.5 * stretch, 0.2, 0.8) * (1 - 0.5 * t.aa);
      t.ih = remap(stretch, 0.2, 0.7) * 0.6;
      t.happy = remap(smile, 0.3, 0.9) * 0.6;

      const gazeRight = (v("eyeLookOutRight") + v("eyeLookInLeft")) / 2;
      const gazeLeft = (v("eyeLookOutLeft") + v("eyeLookInRight")) / 2;
      const up = (v("eyeLookUpLeft") + v("eyeLookUpRight")) / 2;
      const down = (v("eyeLookDownLeft") + v("eyeLookDownRight")) / 2;
      const hUser = gazeRight - gazeLeft; // + = user's right
      // lookAt: yaw > 0 -> avatar's left (+X); pitch > 0 -> down
      t.yaw = (m ? hUser : -hUser) * 24;
      t.pitch = (down - up) * 20;
    } else {
      // Fallback: Kalidokit heuristic face solver
      const clone = lm.map((p) => ({ x: p.x, y: p.y, z: p.z }));
      const f = Kalidokit.Face.solve(clone, {
        runtime: "mediapipe",
        imageSize: { width: W, height: H },
      });
      if (f) {
        const open = (o) => (Number.isFinite(o) ? clamp(1 - o, 0, 1) : 0);
        t.blinkL = m ? open(f.eye.r) : open(f.eye.l);
        t.blinkR = m ? open(f.eye.l) : open(f.eye.r);
        const s = f.mouth.shape;
        t.aa = s.A || 0; t.ee = s.E || 0; t.ih = s.I || 0; t.oh = s.O || 0; t.ou = s.U || 0;
        t.yaw = (m ? 1 : -1) * clamp(f.pupil.x || 0, -1, 1) * 24;
        t.pitch = clamp(f.pupil.y || 0, -1, 1) * 18;
      }
    }
    this.exprTarget = t;
  }

  // ----------------------------------------------------------------- idle
  _buildIdle(now) {
    const idle = new Map();
    const breathe = Math.sin(now * 2.0) * 0.018;
    const F = new THREE.Quaternion().setFromEuler(new THREE.Euler(breathe, 0, 0));
    for (const nm of [B.Spine, B.Chest, B.UpperChest]) {
      const r = this.rest.get(nm);
      if (r) idle.set(nm, new THREE.Quaternion().copy(F).multiply(r.q0w));
    }
    for (const side of ["Left", "Right"]) {
      const s = side === "Left" ? 1 : -1;
      const put = (nm, d) => {
        const r = this.rest.get(nm);
        if (!r || !r.restDir) return;
        const q = new THREE.Quaternion().setFromUnitVectors(r.restDir, d.clone().normalize());
        idle.set(nm, q.multiply(r.q0w));
      };
      const lower = new THREE.Vector3(s * 0.1, -0.95, 0.3);
      put(B[side + "UpperArm"], new THREE.Vector3(s * 0.2, -1, 0));
      put(B[side + "LowerArm"], lower);
      put(B[side + "Hand"], lower);
    }
    return idle;
  }

  // --------------------------------------------------------------- update
  update(vrmScene, dt) {
    const vrm = vrmScene.currentVrm;
    if (!vrm) return;
    if (this.vrm !== vrm) this._bind(vrm);
    const now = performance.now() / 1000;
    dt = clamp(dt, 0.001, 0.1);

    const s = clamp(this.smoothing, 0, 0.9);
    const rate0 = 2 + 40 * (1 - s / 0.9) ** 2; // 1/s when almost still
    const gain = 30; // extra 1/s per radian of error -> fast motion stays snappy
    const idle = this._buildIdle(now);

    for (const r of this.order) {
      const tr = this.tracked.get(r.name);
      const tq =
        tr && now - tr.t < STALE_SECONDS ? tr.q : idle.get(r.name) ?? null;

      if (tq && r.node.parent) {
        r.node.parent.getWorldQuaternion(_pq).invert();
        _lq.copy(_pq).multiply(tq);
      } else {
        _lq.copy(_id); // keep rest-relative (e.g. relaxed fingers)
      }
      const ang = r.node.quaternion.angleTo(_lq);
      const a = this._snap ? 1 : 1 - Math.exp(-(rate0 + gain * ang) * dt);
      r.node.quaternion.slerp(_lq, a);
    }
    this._snap = false;

    // hips translation
    const hips = this.rest.get(B.Hips);
    if (hips) {
      const fresh = now - this.hipsTrackedAt < STALE_SECONDS;
      const tgt = fresh ? this.hipsOffsetTarget : _fx.set(0, 0, 0);
      this.hipsOffset.lerp(tgt, 1 - Math.exp(-(3 + rate0 * 0.3) * dt));
      hips.node.position.copy(hips.pos0).add(this.hipsOffset);
    }

    this._updateExpressions(vrm, now, dt, rate0);
  }

  _updateExpressions(vrm, now, dt, rate0) {
    const manager = vrm.expressionManager;
    const fresh = now - this.exprTarget.t < STALE_SECONDS;
    const t = fresh ? this.exprTarget : this._zeroExpr();
    const k = (rate) => 1 - Math.exp(-rate * dt);
    const fast = k(30 + rate0); // blinks / mouth must be snappy
    const gaze = k(10 + rate0 * 0.5);
    const e = this.expr;
    for (const key of ["blinkL", "blinkR", "aa", "ee", "ih", "oh", "ou", "happy"]) {
      e[key] += (t[key] - e[key]) * (key === "happy" ? k(6) : fast);
    }
    e.yaw += (t.yaw - e.yaw) * gaze;
    e.pitch += (t.pitch - e.pitch) * gaze;

    if (manager) {
      if (this.hasSplitBlink) {
        manager.setValue(E.BlinkLeft, e.blinkL);
        manager.setValue(E.BlinkRight, e.blinkR);
      } else {
        manager.setValue(E.Blink, (e.blinkL + e.blinkR) / 2);
      }
      manager.setValue(E.Aa, e.aa);
      manager.setValue(E.Ee, e.ee);
      manager.setValue(E.Ih, e.ih);
      manager.setValue(E.Oh, e.oh);
      manager.setValue(E.Ou, e.ou);
      manager.setValue(E.Happy, e.happy);
    }
    if (vrm.lookAt) {
      vrm.lookAt.autoUpdate = false;
      vrm.lookAt.yaw = e.yaw;
      vrm.lookAt.pitch = e.pitch;
    }
  }

  resetExpressions() {
    this.tracked.clear();
    this.exprTarget = { t: -1 };
  }
}
