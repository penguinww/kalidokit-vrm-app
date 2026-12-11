import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { VRMLoaderPlugin, VRMUtils, VRMHumanBoneName } from "@pixiv/three-vrm";

export const DEFAULT_VRM_LOCAL_URL = "/models/Seed-san.vrm";
export const DEFAULT_VRM_CDN_URL =
  "https://cdn.jsdelivr.net/gh/vrm-c/vrm-specification@master/samples/Seed-san/vrm/Seed-san.vrm";

export class VRMScene {
  constructor(container) {
    this.container = container;
    this.currentVrm = null;
    this.isVrm0 = false;
    this.restHipsY = 0.9;
    this._objectUrl = null;
    this._idleTime = 0;

    // Renderer
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: "high-performance",
    });
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    // Scene
    this.scene = new THREE.Scene();

    // Camera (framed nicely for upper-body / full-body VRM avatar)
    this.camera = new THREE.PerspectiveCamera(
      35,
      container.clientWidth / container.clientHeight,
      0.1,
      100
    );
    this.camera.position.set(0.0, 1.35, 2.3);

    // OrbitControls
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 0.5;
    this.controls.maxDistance = 8.0;
    this.controls.maxPolarAngle = Math.PI * 0.85;
    this.controls.target.set(0.0, 1.15, 0.0);
    this.controls.update();

    this._setupLighting();
    this._setupEnvironment();

    // GLTF + VRM loader
    this.loader = new GLTFLoader();
    this.loader.crossOrigin = "anonymous";
    this.loader.register((parser) => new VRMLoaderPlugin(parser));

    this._onResize = this.handleResize.bind(this);
    window.addEventListener("resize", this._onResize);
  }

  _setupLighting() {
    const hemiLight = new THREE.HemisphereLight(0xeef6ff, 0x2a2f45, 0.85);
    hemiLight.position.set(0, 4, 0);
    this.scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.45);
    keyLight.position.set(1.5, 2.5, 2.2);
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x7cc4ff, 0.65);
    rimLight.position.set(-2.0, 1.8, -2.0);
    this.scene.add(rimLight);
  }

  _setupEnvironment() {
    const grid = new THREE.GridHelper(10, 20, 0x3b486b, 0x1e2538);
    grid.position.y = 0;
    grid.material.opacity = 0.45;
    grid.material.transparent = true;
    this.scene.add(grid);

    const ringGeo = new THREE.RingGeometry(0.55, 0.58, 64);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.35,
      side: THREE.DoubleSide,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.002;
    this.scene.add(ring);
  }

  handleResize() {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  resetCamera() {
    this.camera.position.set(0.0, 1.35, 2.3);
    this.controls.target.set(0.0, 1.15, 0.0);
    this.controls.update();
  }

  async loadDefaultVRM(onProgress) {
    try {
      return await this.loadVRMFromURL(DEFAULT_VRM_LOCAL_URL, onProgress);
    } catch (localErr) {
      console.warn(
        "Local default VRM unavailable, falling back to CDN:",
        localErr
      );
      return await this.loadVRMFromURL(DEFAULT_VRM_CDN_URL, onProgress);
    }
  }

  async loadVRMFromFile(file, onProgress) {
    const blobUrl = URL.createObjectURL(file);
    try {
      const vrm = await this.loadVRMFromURL(blobUrl, onProgress);
      if (this._objectUrl) {
        URL.revokeObjectURL(this._objectUrl);
      }
      this._objectUrl = blobUrl;
      return vrm;
    } catch (err) {
      URL.revokeObjectURL(blobUrl);
      throw err;
    }
  }

  loadVRMFromURL(url, onProgress) {
    return new Promise((resolve, reject) => {
      this.loader.load(
        url,
        (gltf) => {
          const vrm = gltf.userData.vrm;
          if (!vrm) {
            reject(new Error("Loaded file does not contain valid VRM data."));
            return;
          }

          // Optimize geometry & skeletons
          VRMUtils.removeUnnecessaryVertices(gltf.scene);
          VRMUtils.combineSkeletons(gltf.scene);

          // Dispose previous model cleanly
          this._disposeCurrentVrm();

          // Rotate VRM 0.x models 180deg around Y so both VRM 0.x and VRM 1.0 face +Z
          VRMUtils.rotateVRM0(vrm);

          // Prevent frustum culling artifacts on skinned meshes
          vrm.scene.traverse((obj) => {
            if (obj.isMesh) {
              obj.frustumCulled = false;
            }
          });

          this.scene.add(vrm.scene);
          this.currentVrm = vrm;
          this.isVrm0 = vrm.meta?.metaVersion === "0";

          // Capture natural standing hips height so hips motion stays grounded
          const hipsNode = vrm.humanoid?.getNormalizedBoneNode(
            VRMHumanBoneName.Hips
          );
          this.restHipsY = hipsNode ? hipsNode.position.y : 0.9;

          // Disable automatic target lookAt so pupil tracking controls yaw/pitch directly
          if (vrm.lookAt) {
            vrm.lookAt.autoUpdate = false;
          }

          // Put model into a relaxed A-pose until tracking starts
          this.applyRelaxedPose(1.0);

          // Frame camera around the loaded avatar's head/torso
          this._frameLoadedAvatar(vrm);

          resolve(vrm);
        },
        (progress) => {
          if (onProgress && progress.total > 0) {
            onProgress(Math.round((progress.loaded / progress.total) * 100));
          }
        },
        (error) => reject(error)
      );
    });
  }

  _frameLoadedAvatar(vrm) {
    const headNode = vrm.humanoid?.getRawBoneNode(VRMHumanBoneName.Head);
    if (headNode) {
      vrm.scene.updateMatrixWorld(true);
      const headPos = new THREE.Vector3();
      headNode.getWorldPosition(headPos);
      const targetY = Math.max(0.7, headPos.y - 0.25);
      this.controls.target.set(0, targetY, 0);
      this.camera.position.set(0, targetY + 0.18, 2.25);
      this.controls.update();
    }
  }

  applyRelaxedPose(lerpFactor = 0.08) {
    if (!this.currentVrm?.humanoid) return;
    const sign = this.isVrm0 ? 1 : -1;

    const setBoneEuler = (boneName, x, y, z) => {
      const node = this.currentVrm.humanoid.getNormalizedBoneNode(boneName);
      if (!node) return;
      const targetQuat = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(x * sign, y, z * sign, "XYZ")
      );
      node.quaternion.slerp(targetQuat, lerpFactor);
    };

    const breathe = Math.sin(this._idleTime * 2.0) * 0.02;
    setBoneEuler(VRMHumanBoneName.Hips, 0, 0, 0);
    setBoneEuler(VRMHumanBoneName.Spine, breathe, 0, 0);
    setBoneEuler(VRMHumanBoneName.Chest, breathe * 0.5, 0, 0);
    setBoneEuler(VRMHumanBoneName.Neck, -breathe * 0.5, 0, 0);
    setBoneEuler(VRMHumanBoneName.LeftUpperArm, 0, 0, 1.18 + breathe * 0.6);
    setBoneEuler(VRMHumanBoneName.RightUpperArm, 0, 0, -1.18 - breathe * 0.6);
    setBoneEuler(VRMHumanBoneName.LeftLowerArm, 0, 0.12, 0.08);
    setBoneEuler(VRMHumanBoneName.RightLowerArm, 0, -0.12, -0.08);
    setBoneEuler(VRMHumanBoneName.LeftHand, 0, 0, 0);
    setBoneEuler(VRMHumanBoneName.RightHand, 0, 0, 0);
    setBoneEuler(VRMHumanBoneName.LeftUpperLeg, 0, 0, 0);
    setBoneEuler(VRMHumanBoneName.RightUpperLeg, 0, 0, 0);
    setBoneEuler(VRMHumanBoneName.LeftLowerLeg, 0, 0, 0);
    setBoneEuler(VRMHumanBoneName.RightLowerLeg, 0, 0, 0);

    const hipsNode = this.currentVrm.humanoid.getNormalizedBoneNode(
      VRMHumanBoneName.Hips
    );
    if (hipsNode) {
      hipsNode.position.lerp(
        new THREE.Vector3(0, this.restHipsY, 0),
        lerpFactor
      );
    }
  }

  _disposeCurrentVrm() {
    if (!this.currentVrm) return;
    this.scene.remove(this.currentVrm.scene);
    VRMUtils.deepDispose(this.currentVrm.scene);
    this.currentVrm = null;
  }

  update(deltaSeconds, isTracking) {
    this._idleTime += deltaSeconds;
    if (!isTracking && this.currentVrm) {
      this.applyRelaxedPose(Math.min(1, deltaSeconds * 5));
    }
    if (this.currentVrm) {
      this.currentVrm.update(deltaSeconds);
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    window.removeEventListener("resize", this._onResize);
    this._disposeCurrentVrm();
    if (this._objectUrl) {
      URL.revokeObjectURL(this._objectUrl);
    }
    this.controls.dispose();
    this.renderer.dispose();
  }
}
