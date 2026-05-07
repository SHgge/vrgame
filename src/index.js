/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import * as THREE from 'three';

import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Text } from 'troika-three-text';
import { XR_BUTTONS } from 'gamepad-wrapper';
import { gsap } from 'gsap';
import { init } from './init.js';

const ROUND_DURATION = 60;
const LEADERBOARD_KEY = 'vrTargetLeaderboard';
const LEADERBOARD_LIMIT = 8;
const FONT_PATH = 'assets/SpaceMono-Bold.ttf';

// --- Holographic HUD design tokens (cyan command-deck style) ---
const HUD = {
	bgGlass: 0x081220,
	bgGlassOpacity: 0.78,
	borderPrimary: 0x00e5ff,
	borderGlow: 0x00e5ff,
	textPrimary: 0xe8faff,
	textSecondary: 0x7fb8d4,
	accentWarning: 0xffb400,
	accentDanger: 0xff3b5c,
	accentSuccess: 0x00ff9c,
	gold: 0xffd24a,
	silver: 0xc8d4e0,
	bronze: 0xe08a4c,
};

const bullets = {};
const forwardVector = new THREE.Vector3(0, 0, -1);
const bulletSpeed = 10;
const bulletTimeToLive = 1;
const gunTargetSize = 0.5;
const gunRotationFix = new THREE.Euler(-0.1, Math.PI, 0);
const gunOffsetOneHanded = new THREE.Vector3(0, 0.05, -0.1);
const gunRig = new THREE.Object3D();

const tmpEuler = new THREE.Euler();
const tmpRightWorld = new THREE.Vector3();
const tmpLeftWorld = new THREE.Vector3();
const HANDS_MIN_DIST_SQ = 0.0025;
const muzzleOffset = new THREE.Vector3(0, 0, -0.4);

const blasterGroup = new THREE.Group();
const targets = [];
let bulletPrototype = null;
let gunReady = false;

const recoilSettings = {
	kickbackStrength: 0.05,
	pitchStrength: 0.2,
	swayStrength: 0.03,
	decay: 7,
	perShot: 0.8,
};
let recoilStrength = 0;
let recoilSwayDirection = 0;

let playerName = '';
let gameState = 'idle';
let timeLeft = ROUND_DURATION;
let score = 0;
let hits = 0;

let laserSound, scoreSound, tickSound, audioListener;
let lastTickSecond = -1;
const TICK_WARNING_SECONDS = 5;

const headerText = new Text();
const scoreText = new Text();
const timerText = new Text();
const leaderboardText = new Text();
const messageText = new Text();

function getLeaderboard() {
	try {
		const raw = localStorage.getItem(LEADERBOARD_KEY);
		const arr = raw ? JSON.parse(raw) : [];
		return Array.isArray(arr) ? arr : [];
	} catch {
		return [];
	}
}

function saveScoreToLeaderboard(name, finalScore, finalHits) {
	const board = getLeaderboard();
	board.push({
		name,
		score: finalScore,
		hits: finalHits,
		date: new Date().toISOString().slice(0, 10),
	});
	board.sort((a, b) => b.hits - a.hits || b.score - a.score);
	const trimmed = board.slice(0, LEADERBOARD_LIMIT);
	try {
		localStorage.setItem(LEADERBOARD_KEY, JSON.stringify(trimmed));
	} catch {
		// localStorage unavailable
	}
	return trimmed;
}

function formatLeaderboard(board, highlightName) {
	const lines = ['*** ACHIEVEMENT BOARD ***', '------------------------'];
	if (board.length === 0) {
		lines.push('  (хоосон)');
	} else {
		board.forEach((entry, i) => {
			const rank = String(i + 1).padStart(2, ' ');
			const name = entry.name.padEnd(12, ' ').slice(0, 12);
			const hs = String(entry.hits).padStart(3, ' ');
			const marker = entry.name === highlightName ? '>' : ' ';
			lines.push(`${marker}${rank}. ${name} ${hs}H`);
		});
	}
	return lines.join('\n');
}

function refreshLeaderboardDisplay(highlightName) {
	// New holographic structured board
	refreshLeaderboardHologram(highlightName);
	// Legacy text fallback (kept for any code that still reads the .text)
	leaderboardText.text = formatLeaderboard(getLeaderboard(), highlightName);
	leaderboardText.sync();
}

function updateScoreDisplay() {
	const clamped = Math.max(0, Math.min(99999, score));
	scoreText.text = String(clamped).padStart(5, '0');
	scoreText.sync();
}

function updateTimerDisplay() {
	const t = Math.max(0, Math.ceil(timeLeft));
	const m = Math.floor(t / 60);
	const s = t % 60;
	timerText.text = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
	timerText.sync();
}

function updateHeaderDisplay() {
	// Player name now lives on the holographic Achievement Board, not on a
	// camera-attached HUD. Push the latest name to the board's header plate.
	updatePlayerNameOnBoard(playerName);
}

function normalizeGunModel(model) {
	const initialBox = new THREE.Box3().setFromObject(model);
	const size = new THREE.Vector3();
	initialBox.getSize(size);
	const maxDim = Math.max(size.x, size.y, size.z);
	if (Number.isFinite(maxDim) && maxDim > 0) {
		const scale = gunTargetSize / maxDim;
		model.scale.setScalar(scale);
	}

	const scaledBox = new THREE.Box3().setFromObject(model);
	const center = new THREE.Vector3();
	scaledBox.getCenter(center);

	model.rotation.copy(gunRotationFix);
	const rotMatrix = new THREE.Matrix4().makeRotationFromEuler(gunRotationFix);
	const rotatedCenter = center.clone().applyMatrix4(rotMatrix);
	model.position.copy(rotatedCenter).negate();
}

function setBranchVisible(obj, value) {
	obj.traverse((child) => {
		child.visible = value;
	});
}

// ============================================================
// HUD: Holographic panel base + leaderboard widgets
// ============================================================

// L-shaped corner bracket pointing inward toward the panel center.
// `corner` ∈ {'tl','tr','bl','br'}. Size is the leg length in meters.
function createCornerBracket(size, color, corner) {
	const xDir = corner.includes('l') ? 1 : -1;
	const yDir = corner.includes('t') ? -1 : 1;
	const points = [
		new THREE.Vector3(0, yDir * size, 0),
		new THREE.Vector3(0, 0, 0),
		new THREE.Vector3(xDir * size, 0, 0),
	];
	const geom = new THREE.BufferGeometry().setFromPoints(points);
	return new THREE.Line(
		geom,
		new THREE.LineBasicMaterial({
			color,
			transparent: true,
			opacity: 1.0,
			linewidth: 2,
		}),
	);
}

// Subtle horizontal scanline texture used as a hologram overlay.
let scanlineTexture = null;
function getScanlineTexture() {
	if (scanlineTexture) return scanlineTexture;
	const c = document.createElement('canvas');
	c.width = 4;
	c.height = 256;
	const ctx = c.getContext('2d');
	ctx.fillStyle = 'rgba(0,229,255,0)';
	ctx.fillRect(0, 0, c.width, c.height);
	ctx.fillStyle = 'rgba(0,229,255,0.10)';
	for (let y = 0; y < c.height; y += 4) ctx.fillRect(0, y, c.width, 1);
	const tex = new THREE.CanvasTexture(c);
	tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
	tex.minFilter = THREE.LinearFilter;
	tex.magFilter = THREE.LinearFilter;
	scanlineTexture = tex;
	return tex;
}

// Build a holographic glass panel: translucent dark backing, cyan stroke,
// corner brackets, faint scanlines. Returns a Group with children laid out
// in its local XY plane (Z = 0). Use as a parent for content.
function createHologramPanel(width, height, options = {}) {
	const {
		bgColor = HUD.bgGlass,
		bgOpacity = HUD.bgGlassOpacity,
		borderColor = HUD.borderPrimary,
		cornerSize = 0.045,
		showScanlines = true,
	} = options;

	const group = new THREE.Group();

	// Background plane
	const bgMat = new THREE.MeshBasicMaterial({
		color: bgColor,
		transparent: true,
		opacity: bgOpacity,
		side: THREE.DoubleSide,
		depthWrite: false,
	});
	const bg = new THREE.Mesh(new THREE.PlaneGeometry(width, height), bgMat);
	bg.position.z = 0;
	group.add(bg);

	// Optional scanline overlay (additive)
	if (showScanlines) {
		const scanMat = new THREE.MeshBasicMaterial({
			map: getScanlineTexture(),
			transparent: true,
			opacity: 0.5,
			depthWrite: false,
			blending: THREE.AdditiveBlending,
		});
		const scan = new THREE.Mesh(
			new THREE.PlaneGeometry(width, height),
			scanMat,
		);
		// Repeat the small pattern to fill the panel
		scanMat.map.repeat.set(width / 0.04, height / 0.04);
		scan.position.z = 0.0005;
		group.add(scan);
	}

	// Border (rectangular outline)
	const borderGeom = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(-width / 2, -height / 2, 0),
		new THREE.Vector3(width / 2, -height / 2, 0),
		new THREE.Vector3(width / 2, height / 2, 0),
		new THREE.Vector3(-width / 2, height / 2, 0),
		new THREE.Vector3(-width / 2, -height / 2, 0),
	]);
	const border = new THREE.Line(
		borderGeom,
		new THREE.LineBasicMaterial({
			color: borderColor,
			transparent: true,
			opacity: 0.95,
		}),
	);
	border.position.z = 0.001;
	group.add(border);

	// Corner brackets (4 L-shapes, slightly offset inward so they sit just inside the border)
	const inset = cornerSize * 0.15;
	const corners = [
		{ x: -width / 2 + inset, y: height / 2 - inset, type: 'tl' },
		{ x: width / 2 - inset, y: height / 2 - inset, type: 'tr' },
		{ x: -width / 2 + inset, y: -height / 2 + inset, type: 'bl' },
		{ x: width / 2 - inset, y: -height / 2 + inset, type: 'br' },
	];
	corners.forEach(({ x, y, type }) => {
		const bracket = createCornerBracket(cornerSize, borderColor, type);
		bracket.position.set(x, y, 0.002);
		group.add(bracket);
	});

	// Expose backing for runtime tweaks (e.g. critical-state flash)
	group.userData.bgMaterial = bgMat;
	group.userData.borderMaterial = border.material;
	group.userData.borderColor = borderColor;
	return group;
}

// Hexagon medal badge. radius in meters. Filled for top 3, outlined for the rest.
function createHexBadge(radius, color, filled) {
	const points = [];
	for (let i = 0; i < 6; i++) {
		const angle = (i / 6) * Math.PI * 2 + Math.PI / 6; // flat-top hexagon
		points.push(
			new THREE.Vector3(radius * Math.cos(angle), radius * Math.sin(angle), 0),
		);
	}

	const group = new THREE.Group();

	if (filled) {
		const shape = new THREE.Shape();
		shape.moveTo(points[0].x, points[0].y);
		points.slice(1).forEach((p) => shape.lineTo(p.x, p.y));
		shape.lineTo(points[0].x, points[0].y);
		const mesh = new THREE.Mesh(
			new THREE.ShapeGeometry(shape),
			new THREE.MeshBasicMaterial({
				color,
				transparent: true,
				opacity: 0.92,
				side: THREE.DoubleSide,
			}),
		);
		group.add(mesh);
	}

	// Outline (always drawn; gives definition even on filled hex)
	const outlineGeom = new THREE.BufferGeometry().setFromPoints([
		...points,
		points[0],
	]);
	const outline = new THREE.Line(
		outlineGeom,
		new THREE.LineBasicMaterial({
			color,
			transparent: true,
			opacity: filled ? 1.0 : 0.85,
		}),
	);
	outline.position.z = 0.001;
	group.add(outline);

	return group;
}

// Crossed-line "sword" icon (kill marker). Two short diagonal lines forming an X.
function createSwordIcon(size, color) {
	const half = size / 2;
	const geom = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(-half, -half, 0),
		new THREE.Vector3(half, half, 0),
		new THREE.Vector3(-half, half, 0),
		new THREE.Vector3(half, -half, 0),
	]);
	return new THREE.LineSegments(
		geom,
		new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95 }),
	);
}

function rankBadgeColor(rank) {
	if (rank === 1) return HUD.gold;
	if (rank === 2) return HUD.silver;
	if (rank === 3) return HUD.bronze;
	return HUD.borderPrimary;
}

// ============================================================
// Controller laser pointers (post-game UI helper)
// ============================================================

const LASER_DEFAULT_LEN = 3.0; // meters when not hitting anything
const LASER_HIT_TIP_RADIUS = 0.012;

const controllerLasers = { right: null, left: null };

// Each laser: a Group containing a Line (origin → tip) and a small disc
// at the tip that brightens when the ray is hovering a HUD button.
function createControllerLaser(color) {
	const group = new THREE.Group();

	const lineGeom = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(0, 0, 0),
		new THREE.Vector3(0, 0, -LASER_DEFAULT_LEN),
	]);
	const lineMat = new THREE.LineBasicMaterial({
		color,
		transparent: true,
		opacity: 0.85,
	});
	const line = new THREE.Line(lineGeom, lineMat);
	group.add(line);

	const tip = new THREE.Mesh(
		new THREE.CircleGeometry(LASER_HIT_TIP_RADIUS, 16),
		new THREE.MeshBasicMaterial({
			color,
			transparent: true,
			opacity: 0.9,
			side: THREE.DoubleSide,
			depthWrite: false,
		}),
	);
	tip.position.set(0, 0, -LASER_DEFAULT_LEN);
	group.add(tip);

	group.userData.line = line;
	group.userData.lineGeom = lineGeom;
	group.userData.tip = tip;
	group.userData.lineMat = lineMat;
	group.userData.tipMat = tip.material;
	group.userData.defaultColor = color;
	return group;
}

function ensureControllerLaser(controller, hand) {
	if (!controller || !controller.raySpace) return null;
	if (controllerLasers[hand]) return controllerLasers[hand];
	const color = hand === 'right' ? HUD.accentDanger : HUD.accentSuccess;
	const laser = createControllerLaser(color);
	controller.raySpace.add(laser);
	controllerLasers[hand] = laser;
	return laser;
}

function setLaserLength(laser, length, hovered) {
	if (!laser) return;
	// Update line endpoint
	const positions = laser.userData.lineGeom.attributes.position;
	positions.setXYZ(1, 0, 0, -length);
	positions.needsUpdate = true;
	// Move tip disc
	laser.userData.tip.position.z = -length;
	// Hover styling
	const target = hovered ? HUD.accentSuccess : laser.userData.defaultColor;
	laser.userData.lineMat.color.setHex(target);
	laser.userData.tipMat.color.setHex(target);
	laser.userData.tipMat.opacity = hovered ? 1.0 : 0.7;
}

// ============================================================
// HUD: Interactive 3D buttons (controller-raycast clickable)
// ============================================================

const hudButtons = []; // { mesh, hitMesh, onClick, defaultColor, hovered }
const hudRaycaster = new THREE.Raycaster();
const tmpRayOrigin = new THREE.Vector3();
const tmpRayDir = new THREE.Vector3();
const tmpRayQuat = new THREE.Quaternion();
const RAY_FORWARD = new THREE.Vector3(0, 0, -1);

// Build a clickable 3D HUD button (background plane + cyan border + label).
// Returns a Group; `onClick` is registered with the raycaster system.
function createHudButton(label, width, height, color, onClick) {
	const group = new THREE.Group();

	const bgMat = new THREE.MeshBasicMaterial({
		color: 0x081220,
		transparent: true,
		opacity: 0.8,
		side: THREE.DoubleSide,
		depthWrite: false,
	});
	const bg = new THREE.Mesh(new THREE.PlaneGeometry(width, height), bgMat);
	group.add(bg);

	const w = width / 2;
	const h = height / 2;
	const borderGeom = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(-w, -h, 0),
		new THREE.Vector3(w, -h, 0),
		new THREE.Vector3(w, h, 0),
		new THREE.Vector3(-w, h, 0),
		new THREE.Vector3(-w, -h, 0),
	]);
	const borderMat = new THREE.LineBasicMaterial({
		color,
		transparent: true,
		opacity: 1.0,
	});
	const border = new THREE.Line(borderGeom, borderMat);
	border.position.z = 0.001;
	group.add(border);

	const text = new Text();
	text.font = FONT_PATH;
	text.fontSize = height * 0.42;
	text.color = color;
	text.anchorX = 'center';
	text.anchorY = 'middle';
	text.text = label;
	text.letterSpacing = 0.18;
	text.position.z = 0.002;
	text.sync();
	group.add(text);

	hudButtons.push({
		group,
		hitMesh: bg,
		bgMaterial: bgMat,
		borderMaterial: borderMat,
		labelText: text,
		defaultColor: color,
		onClick,
		hovered: false,
	});
	return group;
}

// Per-frame: raycast each non-gun-holding controller against HUD buttons,
// drive hover visuals, update controller laser pointers, fire onClick when
// trigger is pressed over a button.
//   showLasers — when true, lazily attach + show controller lasers
function updateHudInteractions(
	controllers,
	rightGripHeld,
	leftGripHeld,
	showLasers,
) {
	hudButtons.forEach((b) => (b.hovered = false));

	const checkHand = (controller, gripHeld, hand) => {
		const wantsLaser = showLasers && !gripHeld;
		const laser = wantsLaser ? ensureControllerLaser(controller, hand) : controllerLasers[hand];
		if (laser) laser.visible = !!wantsLaser;

		if (!controller || gripHeld) return; // gun is busy → ignore UI

		controller.raySpace.getWorldPosition(tmpRayOrigin);
		controller.raySpace.getWorldQuaternion(tmpRayQuat);
		tmpRayDir.copy(RAY_FORWARD).applyQuaternion(tmpRayQuat).normalize();
		hudRaycaster.set(tmpRayOrigin, tmpRayDir);
		hudRaycaster.far = 5;

		let hovered = false;
		let hitDistance = LASER_DEFAULT_LEN;

		if (hudButtons.length > 0) {
			const meshes = hudButtons.map((b) => b.hitMesh);
			const hits = hudRaycaster.intersectObjects(meshes, false);
			if (hits.length > 0) {
				const hit = hits[0];
				const btn = hudButtons.find((b) => b.hitMesh === hit.object);
				if (btn) {
					btn.hovered = true;
					hovered = true;
					hitDistance = Math.min(hit.distance, LASER_DEFAULT_LEN);
					if (controller.gamepad.getButtonClick(XR_BUTTONS.TRIGGER)) {
						try {
							controller.gamepad.getHapticActuator(0).pulse(0.5, 40);
						} catch {
							// ignore
						}
						btn.onClick();
					}
				}
			}
		}

		if (laser && wantsLaser) setLaserLength(laser, hitDistance, hovered);
	};

	checkHand(controllers.right, rightGripHeld, 'right');
	checkHand(controllers.left, leftGripHeld, 'left');

	// Apply hover visuals on the buttons themselves
	hudButtons.forEach((b) => {
		if (b.hovered) {
			b.bgMaterial.opacity = 0.95;
			b.bgMaterial.color.setHex(0x122436);
			b.borderMaterial.color.setHex(HUD.accentSuccess);
			b.labelText.color = HUD.accentSuccess;
		} else {
			b.bgMaterial.opacity = 0.8;
			b.bgMaterial.color.setHex(0x081220);
			b.borderMaterial.color.setHex(b.defaultColor);
			b.labelText.color = b.defaultColor;
		}
	});
}

// One leaderboard row: hex rank badge + name + sword icon + kill count.
// Returns a Group whose children are positioned relative to row center (y=0).
function createLeaderboardRow(entry, rank, isHighlight, panelWidth) {
	const row = new THREE.Group();
	const isTop3 = rank <= 3;
	const badgeColor = rankBadgeColor(rank);
	const innerLeft = -panelWidth / 2 + 0.05;
	const innerRight = panelWidth / 2 - 0.05;

	// Hex badge (left)
	const badgeRadius = 0.032;
	const badge = createHexBadge(badgeRadius, badgeColor, isTop3);
	badge.position.set(innerLeft + badgeRadius, 0, 0.002);
	row.add(badge);

	// Rank number inside hex
	const rankText = new Text();
	rankText.font = FONT_PATH;
	rankText.fontSize = 0.032;
	rankText.color = isTop3 ? 0x000000 : badgeColor;
	rankText.anchorX = 'center';
	rankText.anchorY = 'middle';
	rankText.text = String(rank);
	rankText.position.set(innerLeft + badgeRadius, 0, 0.004);
	rankText.sync();
	row.add(rankText);

	// Player name
	const nameText = new Text();
	nameText.font = FONT_PATH;
	nameText.fontSize = 0.044;
	nameText.color = isHighlight ? HUD.accentSuccess : HUD.textPrimary;
	nameText.anchorX = 'left';
	nameText.anchorY = 'middle';
	const trimmed =
		entry.name.length > 12 ? entry.name.slice(0, 11) + '…' : entry.name;
	nameText.text = trimmed;
	nameText.position.set(innerLeft + badgeRadius * 2 + 0.025, 0, 0.003);
	nameText.sync();
	row.add(nameText);

	// Sword icon (just before the kill count)
	const sword = createSwordIcon(0.028, HUD.borderPrimary);
	sword.position.set(innerRight - 0.085, 0, 0.003);
	row.add(sword);

	// Kill count (right-aligned)
	const killsText = new Text();
	killsText.font = FONT_PATH;
	killsText.fontSize = 0.046;
	killsText.color = HUD.borderPrimary;
	killsText.anchorX = 'right';
	killsText.anchorY = 'middle';
	killsText.text = String(entry.hits);
	killsText.position.set(innerRight, 0, 0.003);
	killsText.sync();
	row.add(killsText);

	// Highlight strip (left edge accent for the active player's row)
	if (isHighlight) {
		const stripGeom = new THREE.BufferGeometry().setFromPoints([
			new THREE.Vector3(-panelWidth / 2 + 0.012, -0.04, 0.002),
			new THREE.Vector3(-panelWidth / 2 + 0.012, 0.04, 0.002),
		]);
		const strip = new THREE.Line(
			stripGeom,
			new THREE.LineBasicMaterial({
				color: HUD.accentSuccess,
				transparent: true,
				opacity: 0.95,
			}),
		);
		row.add(strip);
	}

	return row;
}

// Holographic Achievement Board panel. Header (title + LIVE + player name)
// + entries area + footer with Restart / Exit-VR buttons.
function createAchievementBoardHologram() {
	const PANEL_W = 0.95;
	const PANEL_H = 1.25;
	const panel = createHologramPanel(PANEL_W, PANEL_H);
	panel.userData.panelWidth = PANEL_W;
	panel.userData.panelHeight = PANEL_H;

	const innerLeft = -PANEL_W / 2 + 0.05;
	const innerRight = PANEL_W / 2 - 0.05;
	const top = PANEL_H / 2;
	const bottom = -PANEL_H / 2;

	// --- HEADER ---
	// Title (smaller, leaves room for player name)
	const titleText = new Text();
	titleText.font = FONT_PATH;
	titleText.fontSize = 0.05;
	titleText.color = HUD.textSecondary;
	titleText.anchorX = 'left';
	titleText.anchorY = 'middle';
	titleText.letterSpacing = 0.18;
	titleText.text = 'LEADERBOARD';
	titleText.position.set(innerLeft, top - 0.07, 0.003);
	titleText.sync();
	panel.add(titleText);

	// LIVE indicator
	const liveDot = new THREE.Mesh(
		new THREE.CircleGeometry(0.012, 16),
		new THREE.MeshBasicMaterial({
			color: HUD.accentDanger,
			transparent: true,
			opacity: 0.95,
		}),
	);
	liveDot.position.set(innerRight - 0.135, top - 0.07, 0.003);
	panel.add(liveDot);

	const liveText = new Text();
	liveText.font = FONT_PATH;
	liveText.fontSize = 0.038;
	liveText.color = HUD.accentDanger;
	liveText.anchorX = 'right';
	liveText.anchorY = 'middle';
	liveText.letterSpacing = 0.15;
	liveText.text = 'LIVE';
	liveText.position.set(innerRight, top - 0.07, 0.003);
	liveText.sync();
	panel.add(liveText);

	// Player name plate — centered below title, larger, accent color
	const playerNameText = new Text();
	playerNameText.font = FONT_PATH;
	playerNameText.fontSize = 0.078;
	playerNameText.color = HUD.accentSuccess;
	playerNameText.anchorX = 'center';
	playerNameText.anchorY = 'middle';
	playerNameText.letterSpacing = 0.1;
	playerNameText.text = '— PLAYER —';
	playerNameText.position.set(0, top - 0.17, 0.003);
	playerNameText.sync();
	panel.add(playerNameText);

	// Decorative chevron lines flanking the player name
	const chevronY = top - 0.17;
	const leftChevGeom = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(innerLeft, chevronY, 0.002),
		new THREE.Vector3(innerLeft + 0.13, chevronY, 0.002),
	]);
	const rightChevGeom = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(innerRight - 0.13, chevronY, 0.002),
		new THREE.Vector3(innerRight, chevronY, 0.002),
	]);
	const chevMat = new THREE.LineBasicMaterial({
		color: HUD.accentSuccess,
		transparent: true,
		opacity: 0.7,
	});
	panel.add(new THREE.Line(leftChevGeom, chevMat));
	panel.add(new THREE.Line(rightChevGeom, chevMat));

	// Header divider
	const divGeom = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(innerLeft, top - 0.24, 0.002),
		new THREE.Vector3(innerRight, top - 0.24, 0.002),
	]);
	const divider = new THREE.Line(
		divGeom,
		new THREE.LineBasicMaterial({
			color: HUD.borderPrimary,
			transparent: true,
			opacity: 0.5,
		}),
	);
	panel.add(divider);

	// --- ENTRIES ---
	const entriesGroup = new THREE.Group();
	entriesGroup.position.set(0, top - 0.32, 0);
	panel.add(entriesGroup);

	// --- FOOTER (buttons) ---
	const footerY = bottom + 0.085;
	const footerDivGeom = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(innerLeft, footerY + 0.07, 0.002),
		new THREE.Vector3(innerRight, footerY + 0.07, 0.002),
	]);
	panel.add(
		new THREE.Line(
			footerDivGeom,
			new THREE.LineBasicMaterial({
				color: HUD.borderPrimary,
				transparent: true,
				opacity: 0.5,
			}),
		),
	);

	const btnW = 0.38;
	const btnH = 0.09;
	const btnGap = 0.04;

	const restartBtn = createHudButton(
		'RESTART',
		btnW,
		btnH,
		HUD.borderPrimary,
		() => {
			if (typeof window.__onRestart === 'function') window.__onRestart();
		},
	);
	restartBtn.position.set(-(btnW / 2 + btnGap / 2), footerY, 0.003);
	panel.add(restartBtn);

	const exitBtn = createHudButton(
		'EXIT VR',
		btnW,
		btnH,
		HUD.accentDanger,
		() => {
			if (typeof window.__onExitVR === 'function') window.__onExitVR();
		},
	);
	exitBtn.position.set(btnW / 2 + btnGap / 2, footerY, 0.003);
	panel.add(exitBtn);

	panel.userData.titleText = titleText;
	panel.userData.liveDot = liveDot;
	panel.userData.liveText = liveText;
	panel.userData.playerNameText = playerNameText;
	panel.userData.entriesGroup = entriesGroup;
	panel.userData.restartButton = restartBtn;
	panel.userData.exitButton = exitBtn;
	return panel;
}

function updatePlayerNameOnBoard(name) {
	if (!achievementPanel || !achievementPanel.userData.playerNameText) return;
	const t = achievementPanel.userData.playerNameText;
	t.text = name ? `— ${name} —` : '— PLAYER —';
	t.sync();
}

let achievementPanel = null;

function refreshLeaderboardHologram(highlightName) {
	if (!achievementPanel) return;
	const entriesGroup = achievementPanel.userData.entriesGroup;
	const panelWidth = achievementPanel.userData.panelWidth;

	// Dispose existing rows
	while (entriesGroup.children.length > 0) {
		const child = entriesGroup.children[0];
		entriesGroup.remove(child);
		child.traverse?.((c) => {
			if (c.geometry) c.geometry.dispose?.();
			if (c.dispose) c.dispose();
		});
	}

	const board = getLeaderboard();

	if (board.length === 0) {
		const empty = new Text();
		empty.font = FONT_PATH;
		empty.fontSize = 0.05;
		empty.color = HUD.textSecondary;
		empty.anchorX = 'center';
		empty.anchorY = 'top';
		empty.text = '— NO RECORDS YET —';
		empty.position.set(0, -0.05, 0.003);
		empty.sync();
		entriesGroup.add(empty);
		return;
	}

	const rowHeight = 0.085;
	const topRowOffset = -0.04; // first row sits below the divider with breathing room
	for (let i = 0; i < Math.min(board.length, LEADERBOARD_LIMIT); i++) {
		const entry = board[i];
		const isHighlight = entry.name === highlightName;
		const row = createLeaderboardRow(entry, i + 1, isHighlight, panelWidth);
		row.position.y = topRowOffset - i * rowHeight;
		entriesGroup.add(row);

		// Subtle separator between top 3 and rest
		if (i === 2 && board.length > 3) {
			const sepY = row.position.y - rowHeight / 2 + 0.01;
			const sepGeom = new THREE.BufferGeometry().setFromPoints([
				new THREE.Vector3(-panelWidth / 2 + 0.12, sepY, 0.002),
				new THREE.Vector3(panelWidth / 2 - 0.12, sepY, 0.002),
			]);
			const sep = new THREE.Line(
				sepGeom,
				new THREE.LineBasicMaterial({
					color: HUD.borderPrimary,
					transparent: true,
					opacity: 0.3,
				}),
			);
			entriesGroup.add(sep);
		}
	}
}

function levelizeQuaternion(srcQuat, outQuat) {
	tmpEuler.setFromQuaternion(srcQuat, 'YXZ');
	tmpEuler.z = 0;
	outQuat.setFromEuler(tmpEuler);
	return outQuat;
}

function tickRecoil(delta) {
	recoilStrength = Math.max(0, recoilStrength - recoilSettings.decay * delta);
}

function applyRecoilToBlaster() {
	if (recoilStrength <= 0) return;
	blasterGroup.translateZ(recoilSettings.kickbackStrength * recoilStrength);
	blasterGroup.rotateX(recoilSettings.pitchStrength * recoilStrength);
	blasterGroup.rotateY(
		recoilSettings.swayStrength * recoilStrength * recoilSwayDirection,
	);
}

function triggerRecoil() {
	recoilStrength = Math.min(1, recoilStrength + recoilSettings.perShot);
	recoilSwayDirection = (Math.random() - 0.5) * 2;
}

function createGunshotBuffer(audioCtx) {
	const sr = audioCtx.sampleRate;
	const duration = 0.35;
	const length = Math.floor(sr * duration);
	const buffer = audioCtx.createBuffer(1, length, sr);
	const data = buffer.getChannelData(0);
	for (let i = 0; i < length; i++) {
		const t = i / sr;
		const crack = (Math.random() * 2 - 1) * Math.exp(-t * 60);
		const body = (Math.random() * 2 - 1) * Math.exp(-t * 9);
		const thump = Math.sin(2 * Math.PI * 75 * t) * Math.exp(-t * 5);
		let s = crack * 0.6 + body * 0.45 + thump * 0.4;
		if (s > 1) s = 1;
		else if (s < -1) s = -1;
		data[i] = s;
	}
	return buffer;
}

function createTickBuffer(audioCtx) {
	const sr = audioCtx.sampleRate;
	const duration = 0.12;
	const length = Math.floor(sr * duration);
	const buffer = audioCtx.createBuffer(1, length, sr);
	const data = buffer.getChannelData(0);
	for (let i = 0; i < length; i++) {
		const t = i / sr;
		const env = Math.exp(-t * 30);
		const tone = Math.sin(2 * Math.PI * 880 * t);
		data[i] = tone * env * 0.55;
	}
	return buffer;
}

function createBulletMesh() {
	const group = new THREE.Group();
	const radius = 0.004;
	const tipH = 0.008;
	const bodyH = 0.012;
	const trailH = 0.18;
	const haloR = 0.014;
	const trailR = 0.014;

	const tip = new THREE.Mesh(
		new THREE.ConeGeometry(radius, tipH, 12),
		new THREE.MeshStandardMaterial({
			color: 0xb87333,
			emissive: 0xff6633,
			emissiveIntensity: 2.4,
			metalness: 0.9,
			roughness: 0.25,
		}),
	);
	tip.rotation.x = -Math.PI / 2;
	tip.position.z = -tipH / 2;
	group.add(tip);

	const body = new THREE.Mesh(
		new THREE.CylinderGeometry(radius, radius, bodyH, 12),
		new THREE.MeshStandardMaterial({
			color: 0xc89a3c,
			emissive: 0xff7722,
			emissiveIntensity: 1.4,
			metalness: 0.85,
			roughness: 0.3,
		}),
	);
	body.rotation.x = Math.PI / 2;
	body.position.z = bodyH / 2;
	group.add(body);

	const halo = new THREE.Mesh(
		new THREE.SphereGeometry(haloR, 12, 12),
		new THREE.MeshBasicMaterial({
			color: 0xffcc55,
			transparent: true,
			opacity: 0.55,
			blending: THREE.AdditiveBlending,
			depthWrite: false,
		}),
	);
	group.add(halo);

	const trail = new THREE.Mesh(
		new THREE.ConeGeometry(trailR, trailH, 12, 1, true),
		new THREE.MeshBasicMaterial({
			color: 0xffaa33,
			transparent: true,
			opacity: 0.5,
			blending: THREE.AdditiveBlending,
			depthWrite: false,
			side: THREE.DoubleSide,
		}),
	);
	trail.rotation.x = Math.PI / 2;
	trail.position.z = bodyH + trailH / 2;
	group.add(trail);

	return group;
}

function attachProceduralBullet(gunModel) {
	bulletPrototype = createBulletMesh();
	bulletPrototype.name = 'bullet';

	if (gunModel) {
		blasterGroup.updateMatrixWorld(true);
		const box = new THREE.Box3().setFromObject(gunModel);
		const cx = (box.min.x + box.max.x) / 2;
		const cy = (box.min.y + box.max.y) / 2;
		const muzzleZ = box.min.z - 0.02;
		bulletPrototype.position.set(cx, cy, muzzleZ);
	} else {
		bulletPrototype.position.copy(muzzleOffset);
	}

	gunRig.add(bulletPrototype);
	setBranchVisible(bulletPrototype, false);
	gunReady = true;
}

function startRound(name) {
	playerName = name;
	gameState = 'ready';
	timeLeft = ROUND_DURATION;
	score = 0;
	hits = 0;
	lastTickSecond = -1;
	updateHeaderDisplay();
	updateScoreDisplay();
	updateTimerDisplay();
	timerText.color = 0x66ddff;
	messageText.text = '';
	messageText.sync();
	refreshLeaderboardDisplay(playerName);
}

function endRound() {
	gameState = 'ended';
	saveScoreToLeaderboard(playerName, score, hits);
	refreshLeaderboardDisplay(playerName);
	messageText.text = `GAME OVER\n${playerName}: ${score} (${hits} hits)\nPress RESTART to play again`;
	messageText.sync();
}

function restartGame() {
	if (!playerName) {
		window.location.reload();
		return;
	}
	startRound(playerName);
}

// Reset every piece of game state so a fresh player can sign in via the HTML
// name overlay. Done in-place (no page reload) — this is critical for Quest
// browser, where reload from inside an immersive VR session is unreliable
// and frequently leaves the next player stuck on a half-loaded page.
function resetForNewPlayer(scene) {
	playerName = '';
	gameState = 'idle';
	score = 0;
	hits = 0;
	timeLeft = ROUND_DURATION;
	lastTickSecond = -1;
	recoilStrength = 0;

	// Remove any in-flight bullets so they don't keep flying through the scene
	Object.values(bullets).forEach((b) => {
		if (scene && b.parent === scene) scene.remove(b);
		else if (b.parent) b.parent.remove(b);
	});
	Object.keys(bullets).forEach((k) => delete bullets[k]);

	// Refresh HUD widgets
	refreshLeaderboardDisplay('');
	updatePlayerNameOnBoard('');
	updateScoreDisplay();
	updateTimerDisplay();
	if (timerText) timerText.color = 0x66ddff;
	messageText.text = '';
	messageText.sync();

	// Hide gun (will reappear once a new round begins and grip is held)
	blasterGroup.visible = false;

	// Re-display the name-entry HTML overlay with a clean input
	const overlay = document.getElementById('nameOverlay');
	if (overlay) {
		overlay.style.display = 'flex';
		const input = document.getElementById('playerNameInput');
		const btn = document.getElementById('startBtn');
		if (input) {
			input.value = '';
			try {
				input.focus();
			} catch {
				// focus can throw in some XR contexts — ignore
			}
		}
		if (btn) btn.disabled = true;
	}
}

function exitVR(renderer, scene) {
	const session = renderer && renderer.xr && renderer.xr.getSession();

	// Not in VR — reset right away so the next player gets the overlay.
	if (!session) {
		resetForNewPlayer(scene);
		return;
	}

	// Hide gun + game-over message immediately so the headset doesn't keep
	// showing stale state during the session-end transition.
	blasterGroup.visible = false;
	if (messageText) {
		messageText.text = '';
		messageText.sync();
	}

	// Wait for the headset to ACTUALLY exit immersive mode before doing the
	// expensive HUD reset (text resync, leaderboard rebuild). Doing it inside
	// the session causes a 1+ second frame stall and racing with the
	// renderer's "Can't change size while VR device is presenting" guard.
	let done = false;
	const onEnd = () => {
		if (done) return;
		done = true;
		renderer.xr.removeEventListener('sessionend', onEnd);
		// Defer one tick so the renderer has fully torn down the XR state
		setTimeout(() => resetForNewPlayer(scene), 0);
	};
	renderer.xr.addEventListener('sessionend', onEnd);

	try {
		session.end();
	} catch {
		// If end() throws synchronously the sessionend event won't fire — fall
		// back to an immediate reset so the player isn't stuck.
		onEnd();
	}

	// Final safety: if for some reason sessionend never fires (rare), force
	// reset after 1.5s so the next player can sign in.
	setTimeout(() => {
		if (!done) onEnd();
	}, 1500);
}

function buildSpaceEnvironment(scene) {
	const starCount = 3000;
	const starPositions = new Float32Array(starCount * 3);
	const starColors = new Float32Array(starCount * 3);
	const starColor = new THREE.Color();
	for (let i = 0; i < starCount; i++) {
		const r = 80 + Math.random() * 60;
		const theta = Math.random() * Math.PI * 2;
		const phi = Math.acos(2 * Math.random() - 1);
		starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
		starPositions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
		starPositions[i * 3 + 2] = r * Math.cos(phi);

		const tint = Math.random();
		if (tint < 0.7) {
			starColor.setRGB(1, 1, 1);
		} else if (tint < 0.85) {
			starColor.setHSL(0.6, 0.5, 0.8);
		} else {
			starColor.setHSL(0.08, 0.6, 0.7);
		}
		starColors[i * 3] = starColor.r;
		starColors[i * 3 + 1] = starColor.g;
		starColors[i * 3 + 2] = starColor.b;
	}
	const starGeo = new THREE.BufferGeometry();
	starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
	starGeo.setAttribute('color', new THREE.BufferAttribute(starColors, 3));
	const starMat = new THREE.PointsMaterial({
		size: 0.7,
		sizeAttenuation: true,
		vertexColors: true,
		transparent: true,
		opacity: 0.95,
		depthWrite: false,
	});
	const stars = new THREE.Points(starGeo, starMat);
	stars.name = 'starfield';
	scene.add(stars);

	const planet1 = new THREE.Mesh(
		new THREE.SphereGeometry(8, 32, 32),
		new THREE.MeshStandardMaterial({
			color: 0x3355aa,
			emissive: 0x112244,
			emissiveIntensity: 0.4,
			roughness: 0.9,
			metalness: 0.1,
		}),
	);
	planet1.position.set(-30, 12, -55);
	scene.add(planet1);

	const planet2 = new THREE.Mesh(
		new THREE.SphereGeometry(4, 32, 32),
		new THREE.MeshStandardMaterial({
			color: 0xcc6633,
			emissive: 0x441100,
			emissiveIntensity: 0.6,
			roughness: 0.8,
			metalness: 0.0,
		}),
	);
	planet2.position.set(40, 18, -45);
	scene.add(planet2);

	const ring = new THREE.Mesh(
		new THREE.RingGeometry(5.5, 8.5, 64),
		new THREE.MeshBasicMaterial({
			color: 0xffcc88,
			side: THREE.DoubleSide,
			transparent: true,
			opacity: 0.55,
		}),
	);
	ring.rotation.x = Math.PI / 2.4;
	planet2.add(ring);

	const nebulaConfigs = [
		{ color: 0x6633aa, pos: [25, 15, -70], size: 35 },
		{ color: 0xaa3366, pos: [-40, 8, -60], size: 28 },
		{ color: 0x33aaaa, pos: [10, 25, -90], size: 40 },
	];
	nebulaConfigs.forEach(({ color, pos, size }) => {
		const nebula = new THREE.Mesh(
			new THREE.SphereGeometry(size, 16, 16),
			new THREE.MeshBasicMaterial({
				color,
				transparent: true,
				opacity: 0.08,
				side: THREE.BackSide,
				depthWrite: false,
				blending: THREE.AdditiveBlending,
			}),
		);
		nebula.position.set(...pos);
		scene.add(nebula);
	});

	const sunLight = new THREE.DirectionalLight(0xfff2cc, 1.6);
	sunLight.position.set(40, 30, -20);
	scene.add(sunLight);

	const rimLight = new THREE.DirectionalLight(0x6688ff, 0.6);
	rimLight.position.set(-30, 10, 20);
	scene.add(rimLight);

	const ambient = new THREE.AmbientLight(0x223355, 0.35);
	scene.add(ambient);
}

function setupScene({ scene, camera, player, renderer }) {
	buildSpaceEnvironment(scene);

	player.add(blasterGroup);
	blasterGroup.visible = false;
	blasterGroup.add(gunRig);
	gunRig.position.copy(gunOffsetOneHanded);

	const gltfLoader = new GLTFLoader();

	// Map
	gltfLoader.load(
		'assets/space_station_scene_wip_7_test.glb',
		(gltf) => {
			scene.add(gltf.scene);
		},
		undefined,
		(err) => {
			console.warn('map load failed, using fallback floor', err);
			const floor = new THREE.Mesh(
				new THREE.PlaneGeometry(40, 40),
				new THREE.MeshStandardMaterial({ color: 0x222244 }),
			);
			floor.rotation.x = -Math.PI / 2;
			scene.add(floor);
		},
	);

	// Gun
	gltfLoader.load(
		'assets/assault_rifle_-_gsar-30.glb',
		(gltf) => {
			normalizeGunModel(gltf.scene);
			gunRig.add(gltf.scene);
			attachProceduralBullet(gltf.scene);
		},
		undefined,
		(err) => {
			console.warn('gun load failed, using fallback box gun', err);
			const fallback = new THREE.Mesh(
				new THREE.BoxGeometry(0.08, 0.08, gunTargetSize),
				new THREE.MeshStandardMaterial({ color: 0x333333 }),
			);
			gunRig.add(fallback);
			attachProceduralBullet(fallback);
		},
	);

	// Targets
	gltfLoader.load('assets/target.glb', (gltf) => {
		for (let i = 0; i < 3; i++) {
			const target = gltf.scene.clone();
			target.position.set(
				Math.random() * 10 - 5,
				i * 2 + 1,
				-Math.random() * 5 - 5,
			);
			scene.add(target);
			targets.push(target);
		}
	});

	// Score (HUD): keep large numbers tilted at chest level
	scoreText.font = FONT_PATH;
	scoreText.fontSize = 0.52;
	scoreText.color = 0xffa276;
	scoreText.anchorX = 'center';
	scoreText.anchorY = 'middle';
	scoreText.position.set(0, 0.67, -1.44);
	scoreText.rotation.x = -Math.PI / 3.3;
	scene.add(scoreText);
	updateScoreDisplay();

	// HUD timer at the top of the camera view (player name now lives on the
	// achievement board's header, see updatePlayerNameOnBoard).
	timerText.font = FONT_PATH;
	timerText.fontSize = 0.085;
	timerText.color = 0x66ddff;
	timerText.anchorX = 'center';
	timerText.anchorY = 'middle';
	timerText.position.set(0, 0.28, -1);
	camera.add(timerText);
	updateTimerDisplay();

	// Holographic Achievement Board (new HUD)
	achievementPanel = createAchievementBoardHologram();
	achievementPanel.position.set(-0.95, 1.55, -1.4);
	achievementPanel.rotation.y = Math.PI / 9;
	const leaderboardAnchor = player ?? scene;
	leaderboardAnchor.add(achievementPanel);

	// leaderboardText is no longer in the scene graph (replaced by structured
	// rows). Keep the Text instance around so legacy formatters still run, but
	// don't render it.
	leaderboardText.frustumCulled = false;
	refreshLeaderboardDisplay(playerName);

	messageText.font = FONT_PATH;
	messageText.fontSize = 0.22;
	messageText.color = 0xff5577;
	messageText.anchorX = 'center';
	messageText.anchorY = 'middle';
	messageText.lineHeight = 1.3;
	messageText.position.set(0, 1.85, -2.2);
	scene.add(messageText);

	// Audio
	audioListener = new THREE.AudioListener();
	camera.add(audioListener);

	laserSound = new THREE.PositionalAudio(audioListener);
	laserSound.setBuffer(createGunshotBuffer(audioListener.context));
	laserSound.setVolume(0.75);
	laserSound.setRefDistance(2);
	blasterGroup.add(laserSound);

	scoreSound = new THREE.PositionalAudio(audioListener);
	const audioLoader = new THREE.AudioLoader();
	audioLoader.load('assets/score.ogg', (buffer) => {
		scoreSound.setBuffer(buffer);
		scoreText.add(scoreSound);
	});

	tickSound = new THREE.Audio(audioListener);
	tickSound.setBuffer(createTickBuffer(audioListener.context));
	tickSound.setVolume(0.6);

	// Wire up the HTML overlay → start round / restart / exit VR
	if (window.__pendingName) {
		startRound(window.__pendingName);
		window.__pendingName = null;
	}
	window.__onNameSubmitted = (name) => startRound(name);
	window.__onRestart = () => restartGame();
	window.__onExitVR = () => exitVR(renderer, scene);
	// Allow the HTML CLEAR LEADERBOARD button to refresh the in-scene panel
	// after wiping localStorage so the player sees the empty state instantly.
	window.__refreshLeaderboard = () => refreshLeaderboardDisplay(playerName);
}

let hudClock = 0;
let achievementPanelScale = 1; // 0..1 smooth open/close interp
function onFrame(delta, _time, { scene, controllers }) {
	hudClock += delta;
	// Achievement board: hidden during active gameplay so the player has a
	// clean field of view; reappears between rounds (idle / ready / ended)
	// with a 250ms scale animation for a holographic open/close feel.
	if (achievementPanel) {
		const targetScale = gameState === 'playing' ? 0 : 1;
		achievementPanelScale +=
			(targetScale - achievementPanelScale) * Math.min(1, delta * 10);
		const visible = achievementPanelScale > 0.01;
		achievementPanel.visible = visible;

		if (visible) {
			// Subtle holographic float (~±1.5cm, 4s period)
			achievementPanel.position.y =
				1.55 + Math.sin(hudClock * ((Math.PI * 2) / 4)) * 0.015;
			achievementPanel.scale.setScalar(achievementPanelScale);

			// LIVE dot pulse (1Hz, opacity 0.4 → 1.0)
			const liveDot = achievementPanel.userData.liveDot;
			if (liveDot) {
				const pulse = 0.7 + Math.sin(hudClock * Math.PI * 2) * 0.3;
				liveDot.material.opacity = pulse;
				liveDot.scale.setScalar(0.85 + pulse * 0.25);
			}
		}
	}

	if (gameState === 'playing') {
		timeLeft -= delta;
		updateTimerDisplay();

		if (timeLeft <= TICK_WARNING_SECONDS && timeLeft > 0) {
			timerText.color = 0xff4444;
			const secondsLeft = Math.ceil(timeLeft);
			if (secondsLeft !== lastTickSecond) {
				lastTickSecond = secondsLeft;
				if (tickSound && tickSound.buffer) {
					if (tickSound.isPlaying) tickSound.stop();
					tickSound.play();
				}
			}
		} else if (timeLeft > TICK_WARNING_SECONDS) {
			timerText.color = 0x66ddff;
		}

		if (timeLeft <= 0) {
			timeLeft = 0;
			endRound();
		}
	}

	const right = controllers.right;
	const left = controllers.left;
	const rightGrip = right
		? right.gamepad.getButton(XR_BUTTONS.SQUEEZE)
		: false;
	const leftGrip = left ? left.gamepad.getButton(XR_BUTTONS.SQUEEZE) : false;

	if (right) right.mesh.visible = !rightGrip;
	if (left) left.mesh.visible = !leftGrip;

	// HUD interaction: when a hand isn't holding the gun, its trigger can
	// click the holographic Restart / Exit-VR buttons on the leaderboard.
	// Lasers are shown when the round has ended (or hasn't started yet) so
	// the player has a clear pointer for the buttons.
	const showLasers = gameState === 'ended' || gameState === 'ready';
	updateHudInteractions(controllers, rightGrip, leftGrip, showLasers);

	tickRecoil(delta);

	if (gunReady && right && rightGrip) {
		blasterGroup.visible = true;
		gunRig.position.copy(gunOffsetOneHanded);
		blasterGroup.position.copy(right.gripSpace.position);

		if (left && leftGrip) {
			right.gripSpace.getWorldPosition(tmpRightWorld);
			left.gripSpace.getWorldPosition(tmpLeftWorld);
			if (
				tmpLeftWorld.distanceToSquared(tmpRightWorld) > HANDS_MIN_DIST_SQ
			) {
				blasterGroup.lookAt(tmpLeftWorld);
			} else {
				levelizeQuaternion(
					right.gripSpace.quaternion,
					blasterGroup.quaternion,
				);
			}
		} else {
			levelizeQuaternion(
				right.gripSpace.quaternion,
				blasterGroup.quaternion,
			);
		}

		applyRecoilToBlaster();

		if (right.gamepad.getButtonClick(XR_BUTTONS.TRIGGER)) {
			if (gameState === 'ready') gameState = 'playing';
			if (gameState === 'playing') {
				try {
					right.gamepad.getHapticActuator(0).pulse(0.95, 90);
				} catch {
					// ignore
				}
				if (left && leftGrip) {
					try {
						left.gamepad.getHapticActuator(0).pulse(0.6, 70);
					} catch {
						// ignore
					}
				}

				if (laserSound && laserSound.buffer) {
					if (laserSound.isPlaying) laserSound.stop();
					laserSound.setPlaybackRate(0.94 + Math.random() * 0.12);
					laserSound.play();
				}

				const bullet = bulletPrototype.clone();
				setBranchVisible(bullet, true);
				scene.add(bullet);
				bulletPrototype.getWorldPosition(bullet.position);
				bulletPrototype.getWorldQuaternion(bullet.quaternion);

				const directionVector = forwardVector
					.clone()
					.applyQuaternion(bullet.quaternion);
				bullet.userData = {
					velocity: directionVector.multiplyScalar(bulletSpeed),
					timeToLive: bulletTimeToLive,
				};
				bullets[bullet.uuid] = bullet;

				triggerRecoil();
			}
		}
	} else {
		blasterGroup.visible = false;
	}

	Object.values(bullets).forEach((bullet) => {
		if (bullet.userData.timeToLive < 0) {
			delete bullets[bullet.uuid];
			scene.remove(bullet);
			return;
		}
		const deltaVec = bullet.userData.velocity.clone().multiplyScalar(delta);
		bullet.position.add(deltaVec);
		bullet.userData.timeToLive -= delta;

		targets
			.filter((target) => target.visible)
			.forEach((target) => {
				const distance = target.position.distanceTo(bullet.position);
				if (distance < 1) {
					delete bullets[bullet.uuid];
					scene.remove(bullet);

					gsap.to(target.scale, {
						duration: 0.3,
						x: 0,
						y: 0,
						z: 0,
						onComplete: () => {
							target.visible = false;
							setTimeout(() => {
								target.visible = true;
								target.position.x = Math.random() * 10 - 5;
								target.position.z = -Math.random() * 5 - 5;
								gsap.to(target.scale, {
									duration: 0.3,
									x: 1,
									y: 1,
									z: 1,
								});
							}, 1000);
						},
					});

					if (gameState === 'playing') {
						score += 10;
						hits += 1;
						updateScoreDisplay();
						if (scoreSound && scoreSound.buffer) {
							if (scoreSound.isPlaying) scoreSound.stop();
							scoreSound.play();
						}
					}
				}
			});
	});
	gsap.ticker.tick(delta);
}

init(setupScene, onFrame);
