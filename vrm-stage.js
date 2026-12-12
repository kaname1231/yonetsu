import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

/**
 * 佐倉乃々 VRM 1.0 リアルタイム3Dステージ
 * - 呼吸・まばたき・SpringBone髪揺れ・視線追従(LookAt)・リップシンク・表情補間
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
    this.nextBlinkAt = 2.5;
    this.blinkProgress = 0;
    this.isBlinking = false;

    // 表情補間制御
    this.targetExpression = 'neutral';
    this.expressionWeights = { happy: 0, relaxed: 0, surprised: 0, sad: 0 };
    this.expressionResetTimer = null;

    // 音声リップシンク制御
    this.mouthOpen = 0;
    this.externalMouthLevel = 0;

    // タップ時の軽い頷き・反応リアクション
    this.nodEnergy = 0;

    // 初期ポーズ基準角度
    this.basePose = {};

    this._initRenderer();
  }

  _initRenderer() {
    this.scene = new THREE.Scene();

    const w = this.canvas.clientWidth || 430;
    const h = this.canvas.clientHeight || 820;

    this.camera = new THREE.PerspectiveCamera(27, w / h, 0.1, 20);
    this.camera.position.set(0, 1.36, 1.48);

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

    // VRM MToon の白肌・透き通る髪色・瞳をパッと明るく出す正面寄りの柔らかライティング
    const ambient = new THREE.AmbientLight(0xfff6fa, 0.95);
    this.scene.add(ambient);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.55);
    keyLight.position.set(0.35, 1.4, 2.4);
    this.scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xffeaf2, 0.55);
    fillLight.position.set(-1.1, 1.2, 1.6);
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

  async load(url) {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));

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

          this._applyNaturalPose(vrm);
          this._frameCameraToPortrait(vrm);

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
   * Tポーズを解除し、肩の力を抜いた自然な立ち姿にする
   */
  _applyNaturalPose(vrm) {
    const h = vrm.humanoid;
    if (!h) return;

    const get = (name) => h.getNormalizedBoneNode(name);
    const lUpper = get('leftUpperArm');
    const rUpper = get('rightUpperArm');
    const lLower = get('leftLowerArm');
    const rLower = get('rightLowerArm');
    const lHand = get('leftHand');
    const rHand = get('rightHand');
    const spine = get('spine');
    const head = get('head');

    // VRM 1.0: +Z前方時、leftUpperArmは+Xへ伸びるため負のZ回転で下ろす
    if (lUpper) {
      lUpper.rotation.set(0.14, 0.08, -1.24);
      this.basePose.lUpperZ = lUpper.rotation.z;
    }
    if (rUpper) {
      rUpper.rotation.set(0.14, -0.08, 1.24);
      this.basePose.rUpperZ = rUpper.rotation.z;
    }
    if (lLower) lLower.rotation.set(0.16, 0.32, -0.14);
    if (rLower) rLower.rotation.set(0.16, -0.32, 0.14);
    if (lHand) lHand.rotation.set(0.05, 0, -0.08);
    if (rHand) rHand.rotation.set(0.05, 0, 0.08);
    if (spine) spine.rotation.set(0.055, 0, 0);
    if (head) head.rotation.set(-0.02, 0, 0.035);
  }

  /**
   * 縦画面の「ガチ恋距離」にカメラを自動フレーミング
   * 囁きが届くくらい近く、それでいて顔が上下UIに被らず瞳が主役になる構図
   */
  _frameCameraToPortrait(vrm) {
    vrm.scene.updateMatrixWorld(true);
    const head = vrm.humanoid?.getNormalizedBoneNode('head');
    const chest = vrm.humanoid?.getNormalizedBoneNode('upperChest') || vrm.humanoid?.getNormalizedBoneNode('chest');

    const headPos = new THREE.Vector3(0, 1.45, 0);
    const chestPos = new THREE.Vector3(0, 1.22, 0);
    if (head) head.getWorldPosition(headPos);
    if (chest) chest.getWorldPosition(chestPos);

    // 顔が画面のど真ん中に収まり、頭頂部が上部HUDに被らないガチ恋距離
    const focusY = headPos.y + 0.075;
    this.camera.position.set(0, headPos.y + 0.06, 0.94);
    this.camera.lookAt(0, focusY, 0);

    this.lookAtBaseY = headPos.y;
    this.lookAtTarget.position.set(0, headPos.y, 2.0);
  }

  setPointerNormalized(nx, ny) {
    this.pointerX = THREE.MathUtils.clamp(nx, -1, 1);
    this.pointerY = THREE.MathUtils.clamp(ny, -1, 1);
  }

  setExpression(name, holdMs = 4500) {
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

  _updateProceduralMotion(delta, reducedMotion) {
    const h = this.vrm.humanoid;
    if (!h) return;

    const motionScale = reducedMotion ? 0.2 : 1.0;
    const t = this.elapsed;

    // 呼吸による胸と肩の微かな上下
    const breath = Math.sin(t * 1.55) * 0.014 * motionScale;
    const sway = Math.sin(t * 0.72) * 0.018 * motionScale;

    const spine = h.getNormalizedBoneNode('spine');
    const chest = h.getNormalizedBoneNode('chest');
    const neck = h.getNormalizedBoneNode('neck');
    const head = h.getNormalizedBoneNode('head');
    const lUpper = h.getNormalizedBoneNode('leftUpperArm');
    const rUpper = h.getNormalizedBoneNode('rightUpperArm');

    if (spine) {
      spine.rotation.x = 0.055 + breath;
      spine.rotation.z = sway * 0.5;
    }
    if (chest) {
      chest.rotation.x = breath * 0.8;
    }
    if (lUpper && this.basePose.lUpperZ !== undefined) {
      lUpper.rotation.z = this.basePose.lUpperZ - breath * 1.1;
    }
    if (rUpper && this.basePose.rUpperZ !== undefined) {
      rUpper.rotation.z = this.basePose.rUpperZ + breath * 1.1;
    }

    // 指・ポインターへの柔らかい視線と頭の追従
    const lerpSpeed = Math.min(1, delta * 4.5);
    this.smoothLookX = THREE.MathUtils.lerp(this.smoothLookX, this.pointerX, lerpSpeed);
    this.smoothLookY = THREE.MathUtils.lerp(this.smoothLookY, this.pointerY, lerpSpeed);

    // タップ時のさりげない頷き
    if (this.nodEnergy > 0.001) {
      this.nodEnergy = Math.max(0, this.nodEnergy - delta * 2.2);
    }
    const nodOffset = Math.sin(this.nodEnergy * Math.PI) * 0.065 * motionScale;

    if (neck) {
      neck.rotation.y = this.smoothLookX * 0.14 * motionScale;
      neck.rotation.x = (-this.smoothLookY * 0.08 + nodOffset * 0.5) * motionScale;
    }
    if (head) {
      head.rotation.y = this.smoothLookX * 0.16 * motionScale + Math.sin(t * 0.55) * 0.02 * motionScale;
      head.rotation.x = (-0.02 - this.smoothLookY * 0.08 + nodOffset) * motionScale;
      head.rotation.z = (0.03 + Math.sin(t * 0.65) * 0.022) * motionScale;
    }

    // VRM LookAtターゲット更新
    this.lookAtTarget.position.set(
      this.smoothLookX * 0.65,
      (this.lookAtBaseY || 1.42) + this.smoothLookY * 0.35,
      2.0,
    );
  }

  _updateBlink(delta) {
    const em = this.vrm.expressionManager;
    if (!em) return;

    // 笑顔やうっとり中は目を細めているので通常まばたきを抑える
    const suppressBlink = this.expressionWeights.happy > 0.5 || this.expressionWeights.relaxed > 0.5;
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

    // 表情ごとの最適フル値（happy/relaxedは1.0全振りで半目にならず綺麗に笑顔にする）
    const expressionTargets = {
      happy: 1.0,
      relaxed: 1.0,
      surprised: 0.42,
      sad: 0.55,
    };

    const speed = Math.min(1, delta * 7.0);
    for (const key of Object.keys(this.expressionWeights)) {
      const target = this.targetExpression === key ? (expressionTargets[key] ?? 1.0) : 0;
      this.expressionWeights[key] = THREE.MathUtils.lerp(this.expressionWeights[key], target, speed);
      em.setValue(key, this.expressionWeights[key]);
    }

    // リアルタイム音声リップシンク（笑顔中も口が開きすぎない上品な口パクに調整）
    const lipSpeed = Math.min(1, delta * 18.0);
    this.mouthOpen = THREE.MathUtils.lerp(this.mouthOpen, this.externalMouthLevel, lipSpeed);

    const isSmiling = this.expressionWeights.happy > 0.35 || this.expressionWeights.relaxed > 0.35;
    const maxMouth = isSmiling ? 0.24 : 0.42;

    const aa = THREE.MathUtils.clamp(this.mouthOpen * maxMouth, 0, maxMouth);
    const oh = THREE.MathUtils.clamp(this.mouthOpen * (maxMouth * 0.4) * (0.5 + 0.5 * Math.sin(this.elapsed * 11)), 0, maxMouth * 0.45);
    const ih = THREE.MathUtils.clamp(this.mouthOpen * (maxMouth * 0.3) * (0.5 + 0.5 * Math.cos(this.elapsed * 9)), 0, maxMouth * 0.35);

    em.setValue('aa', aa);
    em.setValue('oh', oh);
    em.setValue('ih', ih);
  }
}
