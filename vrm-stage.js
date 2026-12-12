import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

/**
 * 佐倉乃々 VRM 1.0 リアルタイム3Dステージ
 * - 外部ポーズJSON（寝そべり等）適用 ＋ ベースポーズを壊さない呼吸・視線追従・SpringBone髪揺れ
 * - リップシンク ＋ 表情補間（happy=1.0全振り / ベース表情ブレンド）
 */
export class NonoVrmStage {
  constructor(canvas, { onProgress, onReady, onError } = {}) {
    this.canvas = canvas;
    this.onProgress = onProgress;
    this.onReady = onReady;
    this.onError = onError;

    this.vrm = null;
    this.isLoaded = false;
    this.isActive = true;
    this.disposed = false;

    this.clock = new THREE.Clock();
    this.elapsed = 0;

    // 視線・頭の追従ターゲット（正規化 -1..1）
    this.pointerX = 0;
    this.pointerY = 0;
    this.smoothLookX = 0;
    this.smoothLookY = 0;
    this.lookAtTarget = new THREE.Object3D();

    // まばたき制御
    this.nextBlinkAt = 2.6;
    this.blinkProgress = 0;
    this.isBlinking = false;

    // 表情補間制御（デフォルトは寝そべりポーズ由来の優しい微笑みブレンド）
    this.baseExpressions = { happy: 0.19, relaxed: 0.42, surprised: 0, sad: 0 };
    this.targetExpression = 'neutral';
    this.expressionWeights = { happy: 0.19, relaxed: 0.42, surprised: 0, sad: 0 };
    this.expressionResetTimer = null;

    // 音声リップシンク制御
    this.mouthOpen = 0;
    this.externalMouthLevel = 0;

    // タップ時の軽い頷きリアクション
    this.nodEnergy = 0;

    // ベースポーズのクォータニオン退避（呼吸や首動きを安全に合成するため）
    this.baseQuats = {};
    this._tmpQuat = new THREE.Quaternion();
    this._tmpEuler = new THREE.Euler();

    // 彼女モード／ポーズ切替時の距離・ポーズ保持
    this.baseCamPos = new THREE.Vector3();
    this.baseLookTarget = new THREE.Vector3();
    this.baseForward = new THREE.Vector3(0, 0, 1);
    this.relationshipZoom = 0;
    this.targetRelationshipZoom = 0;
    this.cachedPoseData = null;
    this.cachedStayupPoseData = null;

    this._initRenderer();
  }

  _initRenderer() {
    this.scene = new THREE.Scene();

    const w = this.canvas.clientWidth || 430;
    const h = this.canvas.clientHeight || 820;

    this.camera = new THREE.PerspectiveCamera(26, w / h, 0.05, 20);
    this.camera.position.set(0, 1.36, 1.0);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;

    // VRM MToon の白肌・透き通るミント髪・瞳をスクショ並みに明るく出す爽やかハイキー照明
    const ambient = new THREE.AmbientLight(0xffffff, 1.55);
    this.scene.add(ambient);

    const hemi = new THREE.HemisphereLight(0xffffff, 0xf2f7ff, 0.55);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.95);
    keyLight.position.set(0.35, 1.4, 2.6);
    this.scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xf6fbff, 0.85);
    fillLight.position.set(-1.1, 1.1, 1.8);
    this.scene.add(fillLight);

    this.scene.add(this.lookAtTarget);

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.canvas);
  }

  resize() {
    if (!this.renderer || !this.camera) return;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (w <= 0 || h <= 0) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  async load(url, { poseUrl, stayupPoseUrl, initialMode = 'auto' } = {}) {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));

    let poseData = null;
    if (poseUrl) {
      try {
        const res = await fetch(poseUrl);
        if (res.ok) poseData = await res.json();
      } catch (_) {
        poseData = null;
      }
    }
    this.cachedPoseData = poseData;

    let stayupPoseData = null;
    if (stayupPoseUrl) {
      try {
        const res = await fetch(stayupPoseUrl);
        if (res.ok) stayupPoseData = await res.json();
      } catch (_) {
        stayupPoseData = null;
      }
    }
    this.cachedStayupPoseData = stayupPoseData;

    return new Promise((resolve, reject) => {
      loader.load(
        url,
        (gltf) => {
          const vrm = gltf.userData.vrm;
          if (!vrm) {
            const err = new Error('VRM metadata not found');
            this.onError?.(err);
            reject(err);
            return;
          }

          VRMUtils.removeUnnecessaryVertices(gltf.scene);
          VRMUtils.combineSkeletons(gltf.scene);
          VRMUtils.rotateVRM0(vrm);

          vrm.scene.traverse((obj) => {
            obj.frustumCulled = false;
          });

          this.vrm = vrm;
          this.scene.add(vrm.scene);

          const hasSoinePose = Boolean(poseData?.pose || poseData?.Format === 'hapiho.pose');
          const hasStayupPose = Boolean(stayupPoseData?.pose || stayupPoseData?.Format === 'hapiho.pose');
          if (initialMode === 'dive-stayup' && hasStayupPose) {
            this._applyPoseJson(vrm, stayupPoseData);
            this.baseExpressions = { happy: 0.24, relaxed: 0.28, surprised: 0, sad: 0 };
            this.expressionWeights = { ...this.baseExpressions };
            this._captureBaseQuaternions(vrm);
            this._frameCameraToPortrait(vrm, true, { divePreset: 'stayup' });
          } else if (initialMode === 'dive-stayup' && hasSoinePose) {
            this._applyPoseJson(vrm, poseData);
            this.baseExpressions = { happy: 0.22, relaxed: 0.34, surprised: 0, sad: 0 };
            this.expressionWeights = { ...this.baseExpressions };
            this._captureBaseQuaternions(vrm);
            this._frameCameraToPortrait(vrm, true, { divePreset: 'soine' });
          } else if (hasSoinePose && initialMode !== 'stayup') {
            this._applyPoseJson(vrm, poseData);
            this._captureBaseQuaternions(vrm);
            this._frameCameraToPortrait(vrm, true);
          } else {
            this._applyNaturalPose(vrm);
            this._captureBaseQuaternions(vrm);
            this._frameCameraToPortrait(vrm, false);
          }

          if (vrm.lookAt) {
            vrm.lookAt.target = this.lookAtTarget;
          }

          this.isLoaded = true;
          this.onReady?.(vrm);
          this._startLoop();
          resolve(vrm);
        },
        (progress) => {
          if (progress.total > 0) {
            const pct = Math.min(100, Math.round((progress.loaded / progress.total) * 100));
            this.onProgress?.(pct);
          }
        },
        (err) => {
          this.onError?.(err);
          reject(err);
        },
      );
    });
  }

  /**
   * Unity-VRM1.pose.json または hapiho.pose を Three.js VRM 1.0（+Z前方・右手系）へ変換して適用
   */
  _applyPoseJson(vrm, poseData) {
    if (poseData?.Format === 'hapiho.pose') {
      this._applyHapihoPose(vrm, poseData);
      return;
    }

    const converted = {};
    for (const [boneName, tr] of Object.entries(poseData.pose)) {
      if (!tr?.rotation) continue;
      const [x, y, z, w] = tr.rotation;
      // Unity-VRM1（Z反転軸基準）から Three.js VRM1 正規化ボーン座標へ変換
      const q = new THREE.Quaternion(-x, -y, z, w).normalize();
      converted[boneName] = {
        rotation: [q.x, q.y, q.z, q.w],
      };
    }
    vrm.humanoid?.setNormalizedPose(converted);

    // JSON内のデフォルト表情があれば控えめなベース微笑みとして採用
    if (Array.isArray(poseData.expressions)) {
      const map = Object.fromEntries(poseData.expressions);
      this.baseExpressions = {
        happy: Math.min(0.24, Number(map.happy) || 0),
        relaxed: Math.min(0.42, Number(map.relaxed) || 0),
        surprised: 0,
        sad: 0,
      };
      this.expressionWeights = { ...this.baseExpressions };
    }
  }

  /**
   * HAPIHO Pose Studio ネイティブ形式（Format: "hapiho.pose"）の適用
   */
  _applyHapihoPose(vrm, poseData) {
    const rigBones = poseData.Rig?.Bones || [];
    const poseBones = poseData.Bones || {};
    const byId = new Map(rigBones.map((b) => [b.Id, b]));
    const worldRestCache = new Map();

    const getWorldRest = (id) => {
      if (!id || !byId.has(id)) return new THREE.Quaternion();
      if (worldRestCache.has(id)) return worldRestCache.get(id);
      const b = byId.get(id);
      const parentQ = getWorldRest(b.Parent);
      const [rx, ry, rz, rw] = b.Rest?.Rotation || [0, 0, 0, 1];
      const localQ = new THREE.Quaternion(rx, ry, rz, rw).normalize();
      const worldQ = parentQ.clone().multiply(localQ).normalize();
      worldRestCache.set(id, worldQ);
      return worldQ;
    };

    const converted = {};
    for (const b of rigBones) {
      if (!b.Human) continue;
      if (b.Human === 'leftEye' || b.Human === 'rightEye') continue;
      const pb = poseBones[b.Id];
      if (!pb?.Rotation) continue;

      const parentW = getWorldRest(b.Parent);
      const selfW = getWorldRest(b.Id);
      const [px, py, pz, pw] = pb.Rotation;
      const poseLocal = new THREE.Quaternion(px, py, pz, pw).normalize();

      // Unityローカルポーズ → Unity正規化ポーズ回転
      const normUnity = parentW
        .clone()
        .multiply(poseLocal)
        .multiply(selfW.clone().invert())
        .normalize();

      // Unity左手系 → Three.js右手系（X鏡映: (x, -y, -z, w)）
      const q = new THREE.Quaternion(normUnity.x, -normUnity.y, -normUnity.z, normUnity.w).normalize();
      converted[b.Human] = {
        rotation: [q.x, q.y, q.z, q.w],
      };
    }

    vrm.humanoid?.resetNormalizedPose();
    vrm.humanoid?.setNormalizedPose(converted);

    if (poseData.Expressions && typeof poseData.Expressions === 'object') {
      this.baseExpressions = {
        happy: Math.min(0.28, Number(poseData.Expressions.happy) || 0),
        relaxed: Math.min(0.55, Number(poseData.Expressions.relaxed) || 0),
        surprised: 0,
        sad: 0,
      };
      this.expressionWeights = { ...this.baseExpressions };
    }
  }

  _applyNaturalPose(vrm) {
    const h = vrm.humanoid;
    if (!h) return;
    h.resetNormalizedPose();
    const get = (name) => h.getNormalizedBoneNode(name);
    const lUpper = get('leftUpperArm');
    const rUpper = get('rightUpperArm');
    const lLower = get('leftLowerArm');
    const rLower = get('rightLowerArm');
    const spine = get('spine');
    const head = get('head');
    if (lUpper) lUpper.rotation.set(0.16, 0.1, -1.24);
    if (rUpper) rUpper.rotation.set(0.16, -0.1, 1.24);
    if (lLower) lLower.rotation.set(0.22, 0.36, -0.14);
    if (rLower) rLower.rotation.set(0.22, -0.36, 0.14);
    if (spine) spine.rotation.set(0.05, 0.08, 0);
    if (head) head.rotation.set(-0.02, -0.06, 0.055);
  }

  /**
   * 深月DIVE専用：夜更かしモード（頬杖・作業見守りポーズ）⇄ 添い寝モード（FOV33・顎乗せ上目遣い神ドアップ）切替
   */
  setDivePoseMode(mode) {
    if (!this.vrm) return;
    const hasSoinePose = Boolean(this.cachedPoseData?.pose || this.cachedPoseData?.Format === 'hapiho.pose');
    const hasStayupPose = Boolean(this.cachedStayupPoseData?.pose || this.cachedStayupPoseData?.Format === 'hapiho.pose');

    if (mode === 'soine' && hasSoinePose) {
      this._applyPoseJson(this.vrm, this.cachedPoseData);
      this.baseExpressions = { happy: 0.24, relaxed: 0.62, surprised: 0, sad: 0 };
      this.setExpression('relaxed', 3400);
      this._captureBaseQuaternions(this.vrm);
      this._frameCameraToPortrait(this.vrm, true, { divePreset: 'soine' });
    } else if (hasStayupPose) {
      this._applyPoseJson(this.vrm, this.cachedStayupPoseData);
      this.baseExpressions = { happy: 0.24, relaxed: 0.28, surprised: 0, sad: 0 };
      this.setExpression('happy', 2200);
      this._captureBaseQuaternions(this.vrm);
      this._frameCameraToPortrait(this.vrm, true, { divePreset: 'stayup' });
    } else {
      this._applyNaturalPose(this.vrm);
      this._captureBaseQuaternions(this.vrm);
      this._frameCameraToPortrait(this.vrm, false);
    }
    this.vrm.update(0.016);
  }

  _captureBaseQuaternions(vrm) {
    const h = vrm.humanoid;
    if (!h) return;
    for (const name of ['spine', 'chest', 'neck', 'head']) {
      const node = h.getNormalizedBoneNode(name);
      if (node) {
        this.baseQuats[name] = node.quaternion.clone();
      }
    }
  }

  /**
   * 顔のワールド位置・向きを基準に、斜め上目遣いのガチ恋距離へ自動フレーミング
   * divePreset: 'stayup'（はぴほスタジオ風・顎乗せ見守りドアップ） / 'soine'（枕元・斜め低重心）
   */
  _frameCameraToPortrait(vrm, isNesoberi, { divePreset = null } = {}) {
    vrm.scene.updateMatrixWorld(true);
    const head = vrm.humanoid?.getNormalizedBoneNode('head');
    const headPos = new THREE.Vector3(0, 1.4, 0);
    const headQuat = new THREE.Quaternion();

    if (head) {
      head.getWorldPosition(headPos);
      head.getWorldQuaternion(headQuat);
    }

    // デフォルトは水平カメラ
    this.camera.up.set(0, 1, 0);

    if (isNesoberi) {
      const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(headQuat).normalize();
      const side = new THREE.Vector3(1, 0, 0).applyQuaternion(headQuat).normalize();

      if (divePreset === 'stayup') {
        // 夜更かしモード3D：頭頂に満月の余白をたっぷり残しつつ、ポーズ全体が上品に収まる作業見守り距離！
        this.camera.fov = 28.0;
        this.camera.updateProjectionMatrix();

        const camPos = headPos
          .clone()
          .addScaledVector(forward, 1.45)
          .addScaledVector(side, 0.06)
          .add(new THREE.Vector3(0, 0.06, 0));

        const lookTarget = headPos
          .clone()
          .addScaledVector(side, 0.0)
          .add(new THREE.Vector3(0, -0.02, 0));

        this.baseForward.copy(forward);
        this.baseCamPos.copy(camPos);
        this.baseLookTarget.copy(lookTarget);

        this.camera.position.copy(camPos);
        this.camera.lookAt(lookTarget);

        this.lookAtAnchor = camPos.clone();
        this.lookAtTarget.position.copy(camPos);
      } else if (divePreset === 'soine') {
        // 添い寝モード3D：FOV 33.0 ＋ 少し上からの見下ろしアングルで、両腕に顎乗せ＆下の服を隠す神構図！
        this.camera.fov = 33.0;
        this.camera.updateProjectionMatrix();

        const camPos = headPos
          .clone()
          .addScaledVector(forward, 0.65)
          .addScaledVector(side, 0.05)
          .add(new THREE.Vector3(0, 0.26, 0));

        const lookTarget = headPos
          .clone()
          .addScaledVector(side, -0.008)
          .add(new THREE.Vector3(0, 0.025, 0));

        this.baseForward.copy(forward);
        this.baseCamPos.copy(camPos);
        this.baseLookTarget.copy(lookTarget);

        this.camera.position.copy(camPos);
        this.camera.lookAt(lookTarget);

        this.lookAtAnchor = camPos.clone();
        this.lookAtTarget.position.copy(camPos);
      } else {
        this.camera.fov = 26;
        this.camera.updateProjectionMatrix();
        // 顔にもっと寄りつつ、左下まで肩と髪でしっかり埋める密着ガチ恋アングル（乃々ちゃん版）
        const camPos = headPos
          .clone()
          .addScaledVector(forward, 0.94)
          .addScaledVector(side, 0.09)
          .add(new THREE.Vector3(0, 0.12, 0));

        // 両目が画面中央にバッチリ収まり、左下も綺麗に埋まる黄金比ガチ恋アングル
        const lookTarget = headPos
          .clone()
          .addScaledVector(side, -0.028)
          .add(new THREE.Vector3(0, 0.045, 0));

        this.baseForward.copy(forward);
        this.baseCamPos.copy(camPos);
        this.baseLookTarget.copy(lookTarget);

        this.camera.position.copy(camPos);
        this.camera.lookAt(lookTarget);

        this.lookAtAnchor = camPos.clone();
        this.lookAtTarget.position.copy(camPos);
      }
    } else {
      const focusY = headPos.y + 0.075;
      this.baseForward.set(0, 0, 1);
      this.baseCamPos.set(0.14, headPos.y + 0.08, 0.94);
      this.baseLookTarget.set(0, focusY, 0);
      this.camera.position.copy(this.baseCamPos);
      this.camera.lookAt(this.baseLookTarget);
      this.lookAtAnchor = new THREE.Vector3(0.14, headPos.y + 0.08, 2.0);
      this.lookAtTarget.position.copy(this.lookAtAnchor);
    }
  }

  /**
   * 後輩モード / 彼女モード の距離感＆表情ベース切替
   */
  setRelationshipMode(mode) {
    if (mode === 'girlfriend') {
      this.targetRelationshipZoom = 0.06; // 彼女モードはさらに6cm寄る！
      this.baseExpressions = { happy: 0.34, relaxed: 0.45, surprised: 0, sad: 0 };
      this.setExpression('happy', 2600);
    } else {
      this.targetRelationshipZoom = 0;
      this.baseExpressions = { happy: 0.19, relaxed: 0.42, surprised: 0, sad: 0 };
      this.setExpression('neutral', 0);
    }
  }

  setPointerNormalized(nx, ny) {
    this.pointerX = THREE.MathUtils.clamp(nx, -1, 1);
    this.pointerY = THREE.MathUtils.clamp(ny, -1, 1);
  }

  setExpression(name, holdMs = 4800) {
    this.targetExpression = name in this.expressionWeights ? name : 'neutral';
    this.nodEnergy = 1.0;

    if (this.expressionResetTimer) clearTimeout(this.expressionResetTimer);
    if (holdMs > 0) {
      this.expressionResetTimer = setTimeout(() => {
        this.targetExpression = 'neutral';
      }, holdMs);
    }
  }

  setMouthLevel(level) {
    this.externalMouthLevel = THREE.MathUtils.clamp(level, 0, 1);
  }

  setActive(active) {
    this.isActive = active;
    if (active && this.isLoaded) {
      this.clock.getDelta();
    }
  }

  _startLoop() {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const animate = () => {
      if (this.disposed) return;
      requestAnimationFrame(animate);
      if (!this.isActive || !this.vrm) return;

      const delta = Math.min(this.clock.getDelta(), 0.05);
      this.elapsed += delta;

      this._updateProceduralMotion(delta, reducedMotion);
      this._updateBlink(delta);
      this._updateExpressionsAndLipsync(delta);

      this.vrm.update(delta);
      this.renderer.render(this.scene, this.camera);
    };

    requestAnimationFrame(animate);
  }

  _applyDeltaRotation(boneName, rx, ry, rz) {
    const node = this.vrm.humanoid?.getNormalizedBoneNode(boneName);
    const baseQ = this.baseQuats[boneName];
    if (!node || !baseQ) return;
    this._tmpEuler.set(rx, ry, rz, 'XYZ');
    this._tmpQuat.setFromEuler(this._tmpEuler);
    node.quaternion.copy(baseQ).multiply(this._tmpQuat);
  }

  _updateProceduralMotion(delta, reducedMotion) {
    const motionScale = reducedMotion ? 0.2 : 1.0;
    const t = this.elapsed;

    // ベースポーズ（寝そべり等）を崩さずに、自然な呼吸とゆらぎを合成
    const breath = Math.sin(t * 1.45) * 0.015 * motionScale;
    const sway = Math.sin(t * 0.68) * 0.014 * motionScale;

    this._applyDeltaRotation('spine', breath, 0, sway * 0.4);
    this._applyDeltaRotation('chest', breath * 0.8, 0, 0);

    const lerpSpeed = Math.min(1, delta * 4.2);
    this.smoothLookX = THREE.MathUtils.lerp(this.smoothLookX, this.pointerX, lerpSpeed);
    this.smoothLookY = THREE.MathUtils.lerp(this.smoothLookY, this.pointerY, lerpSpeed);

    if (this.nodEnergy > 0.001) {
      this.nodEnergy = Math.max(0, this.nodEnergy - delta * 2.2);
    }
    const nodOffset = Math.sin(this.nodEnergy * Math.PI) * 0.05 * motionScale;

    this._applyDeltaRotation(
      'neck',
      (-this.smoothLookY * 0.05 + nodOffset * 0.4) * motionScale,
      this.smoothLookX * 0.08 * motionScale,
      0,
    );
    this._applyDeltaRotation(
      'head',
      (-this.smoothLookY * 0.06 + nodOffset * 0.8) * motionScale,
      this.smoothLookX * 0.11 * motionScale + Math.sin(t * 0.55) * 0.015 * motionScale,
      Math.sin(t * 0.62) * 0.02 * motionScale,
    );

    if (this.lookAtAnchor) {
      this.lookAtTarget.position.set(
        this.lookAtAnchor.x + this.smoothLookX * 0.5,
        this.lookAtAnchor.y + this.smoothLookY * 0.35,
        this.lookAtAnchor.z,
      );
    }

    // 彼女モード時のさりげない寄りカメラ補間
    if (this.baseCamPos.lengthSq() > 0) {
      this.relationshipZoom = THREE.MathUtils.lerp(
        this.relationshipZoom,
        this.targetRelationshipZoom,
        Math.min(1, delta * 4.0),
      );
      this.camera.position
        .copy(this.baseCamPos)
        .addScaledVector(this.baseForward, -this.relationshipZoom);
      this.camera.lookAt(this.baseLookTarget);
    }
  }

  _updateBlink(delta) {
    const em = this.vrm.expressionManager;
    if (!em) return;

    const suppressBlink = this.expressionWeights.happy > 0.55 || this.expressionWeights.relaxed > 0.7;
    if (suppressBlink) {
      em.setValue('blink', 0);
      return;
    }

    if (!this.isBlinking) {
      this.nextBlinkAt -= delta;
      if (this.nextBlinkAt <= 0) {
        this.isBlinking = true;
        this.blinkProgress = 0;
      }
    } else {
      this.blinkProgress += delta * 7.5;
      const val = this.blinkProgress <= 1
        ? this.blinkProgress
        : Math.max(0, 2 - this.blinkProgress);
      em.setValue('blink', val);
      if (this.blinkProgress >= 2) {
        this.isBlinking = false;
        this.nextBlinkAt = 2.6 + Math.random() * 3.6;
        em.setValue('blink', 0);
      }
    }
  }

  _updateExpressionsAndLipsync(delta) {
    const em = this.vrm.expressionManager;
    if (!em) return;

    // happyは1.0全振りで可愛い三日月笑顔、neutral時はポーズ由来の優しい微笑みへ戻す
    const activeTargets = {
      happy: { happy: 1.0, relaxed: 0, surprised: 0, sad: 0 },
      relaxed: { happy: 0.22, relaxed: 0.85, surprised: 0, sad: 0 },
      surprised: { happy: 0.15, relaxed: 0, surprised: 0.38, sad: 0 },
      sad: { happy: 0, relaxed: 0.2, surprised: 0, sad: 0.5 },
      neutral: this.baseExpressions,
    };

    const goal = activeTargets[this.targetExpression] || this.baseExpressions;
    const speed = Math.min(1, delta * 7.0);
    for (const key of Object.keys(this.expressionWeights)) {
      this.expressionWeights[key] = THREE.MathUtils.lerp(this.expressionWeights[key], goal[key] ?? 0, speed);
      em.setValue(key, this.expressionWeights[key]);
    }

    // リアルタイム音声リップシンク（笑顔中も上品な口パクサイズに抑える）
    const lipSpeed = Math.min(1, delta * 18.0);
    this.mouthOpen = THREE.MathUtils.lerp(this.mouthOpen, this.externalMouthLevel, lipSpeed);

    const isSmiling = this.expressionWeights.happy > 0.55;
    const maxMouth = isSmiling ? 0.24 : 0.4;

    const aa = THREE.MathUtils.clamp(this.mouthOpen * maxMouth, 0, maxMouth);
    const oh = THREE.MathUtils.clamp(this.mouthOpen * (maxMouth * 0.4) * (0.5 + 0.5 * Math.sin(this.elapsed * 11)), 0, maxMouth * 0.45);
    const ih = THREE.MathUtils.clamp(this.mouthOpen * (maxMouth * 0.3) * (0.5 + 0.5 * Math.cos(this.elapsed * 9)), 0, maxMouth * 0.35);

    em.setValue('aa', aa);
    em.setValue('oh', oh);
    em.setValue('ih', ih);
  }
}
