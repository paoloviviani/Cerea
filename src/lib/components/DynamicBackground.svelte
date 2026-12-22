<script lang="ts">
	/*
	 * Starlight: the animated background pattern (Settings → Appearance →
	 * Background pattern). Mounted only while the person has it chosen; the
	 * static patterns (Glow, Bold) stay CSS in `src/styles/appearance.css`.
	 *
	 * Two layers, both drawn from the accent through `--bg-tint` / `--bg-tint-2`
	 * (appearance.css defines them under `:root[data-background]`, which this
	 * option always sets):
	 * - three blurred "aurora" blobs, drifting slowly (pure CSS, paused for
	 *   `prefers-reduced-motion`);
	 * - a canvas of accent-tinted particles that drift, swirl near the cursor,
	 *   link up with faint lines and are pushed by click ripples.
	 *
	 * Guards the other patterns get, this one honours too: the layer is
	 * hidden under reduced transparency / more contrast (CSS below), frozen to
	 * a single frame under `prefers-reduced-motion`. The animation loop runs
	 * only while the tab is shown, the layer is not hidden and motion is not
	 * reduced (`syncLoop`, docs/dev/energy.md).
	 */

	import { onMount } from "svelte";
	import { PATTERN_OFF_QUERY } from "#lib/utils/palettes.ts";

	/** Particle count scales with the viewport, clamped to keep the loop cheap. */
	const MIN_PARTICLES = 40;
	const MAX_PARTICLES = 90;
	const PARTICLES_PER_PX = 1 / 26_000;

	/** The cursor's reach: attract + orbit inside, a gentle push outside, fade to nothing past both. */
	const SWIRL_RADIUS = 90;
	const REPEL_RADIUS = 220;
	/** Beyond this distance two particles are not linked. */
	const LINK_RADIUS = 110;

	const RIPPLE_SPEED = 220; // px per second
	const RIPPLE_LIFE = 0.9; // seconds

	type Particle = {
		x: number;
		y: number;
		vx: number;
		vy: number;
		radius: number;
	};

	type Ripple = {
		x: number;
		y: number;
		age: number;
	};

	let canvas: HTMLCanvasElement | undefined = $state();
	let raf = 0;
	let running = false;
	let lastTime = 0;

	let particles: Particle[] = [];
	let ripples: Ripple[] = [];
	/** The cursor, in canvas coordinates; null until it moves over the page. */
	let pointer: { x: number; y: number } | null = null;

	/** Particle and line colour, recomputed when the theme or accent changes. */
	let ink = { r: 96, g: 165, b: 250 };

	onMount(() => {
		const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
		const patternOff = window.matchMedia(PATTERN_OFF_QUERY);

		/**
		 * The one place that decides whether the loop runs; every change to what
		 * it depends on, or to what is on the canvas, ends here.
		 */
		const syncLoop = () => {
			const visible = !document.hidden && !patternOff.matches;
			if (visible && !reducedMotion.matches) {
				start();
				return;
			}
			stop();
			ripples = [];
			// Held still but on screen: one static frame, in the current colour.
			if (visible) drawFrame(0);
		};
		reducedMotion.addEventListener("change", syncLoop);
		patternOff.addEventListener("change", syncLoop);

		const onResize = () => {
			resize();
			syncLoop();
		};
		window.addEventListener("resize", onResize);
		const onPointerMove = (e: PointerEvent) => {
			const rect = canvas?.getBoundingClientRect();
			if (!rect) return;
			pointer = { x: e.clientX - rect.left, y: e.clientY - rect.top };
		};
		const onPointerDown = (e: PointerEvent) => {
			const rect = canvas?.getBoundingClientRect();
			// A stopped loop never ages a ripple, so none may queue up.
			if (!rect || !running) return;
			ripples.push({ x: e.clientX - rect.left, y: e.clientY - rect.top, age: 0 });
		};
		const releasePointer = () => {
			pointer = null;
		};
		// A lifted finger or pen is gone; a mouse stays where it is.
		const onPointerEnd = (e: PointerEvent) => {
			if (e.pointerType !== "mouse") releasePointer();
		};
		// No related target: the pointer left the page, not just one element.
		const onPointerOut = (e: PointerEvent) => {
			if (!e.relatedTarget) releasePointer();
		};
		window.addEventListener("pointermove", onPointerMove, { passive: true });
		window.addEventListener("pointerdown", onPointerDown, { passive: true });
		window.addEventListener("pointerup", onPointerEnd, { passive: true });
		window.addEventListener("pointercancel", onPointerEnd, { passive: true });
		window.addEventListener("pointerout", onPointerOut, { passive: true });
		window.addEventListener("blur", releasePointer);
		document.addEventListener("visibilitychange", syncLoop);

		// The accent (data-accent) and the theme (.dark) are attributes on <html>;
		// either changes the colour the particles are mixed to.
		const observer = new MutationObserver(() => {
			recomputeInk();
			syncLoop();
		});
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class", "data-accent"],
		});

		recomputeInk();
		resize();
		syncLoop();

		return () => {
			stop();
			reducedMotion.removeEventListener("change", syncLoop);
			patternOff.removeEventListener("change", syncLoop);
			window.removeEventListener("resize", onResize);
			window.removeEventListener("pointermove", onPointerMove);
			window.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("pointerup", onPointerEnd);
			window.removeEventListener("pointercancel", onPointerEnd);
			window.removeEventListener("pointerout", onPointerOut);
			window.removeEventListener("blur", releasePointer);
			document.removeEventListener("visibilitychange", syncLoop);
			observer.disconnect();
		};
	});

	function recomputeInk() {
		const styles = getComputedStyle(document.documentElement);
		const dark = document.documentElement.classList.contains("dark");
		const hex = styles.getPropertyValue(dark ? "--colour-accent" : "--colour-accent-solid").trim();
		const rgb = parseHex(hex);
		if (!rgb) return;
		if (!dark) {
			ink = rgb;
			return;
		}
		// On the dark ground a dim accent (the default Blue) must be lightened a
		// long way to stay visible; a bright one only a little.
		const mix = luminance(rgb) < 0.5 ? 0.65 : 0.35;
		ink = {
			r: Math.round(rgb.r + (255 - rgb.r) * mix),
			g: Math.round(rgb.g + (255 - rgb.g) * mix),
			b: Math.round(rgb.b + (255 - rgb.b) * mix),
		};
	}

	function parseHex(hex: string): { r: number; g: number; b: number } | undefined {
		const match = /^#([0-9a-f]{6})$/i.exec(hex);
		if (!match) return undefined;
		const n = parseInt(match[1], 16);
		return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
	}

	function luminance({ r, g, b }: { r: number; g: number; b: number }): number {
		// Relative luminance (sRGB, gamma folded in approximately) is enough to
		// tell a dim accent from a bright one.
		return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
	}

	function resize() {
		if (!canvas) return;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		canvas.width = Math.round(window.innerWidth * dpr);
		canvas.height = Math.round(window.innerHeight * dpr);
		canvas.style.width = `${window.innerWidth}px`;
		canvas.style.height = `${window.innerHeight}px`;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		seed();
	}

	function seed() {
		const count = Math.max(
			MIN_PARTICLES,
			Math.min(MAX_PARTICLES, Math.round(window.innerWidth * window.innerHeight * PARTICLES_PER_PX))
		);
		particles = Array.from({ length: count }, () => ({
			x: Math.random() * window.innerWidth,
			y: Math.random() * window.innerHeight,
			// Slow drift: a few pixels a second.
			vx: (Math.random() - 0.5) * 10,
			vy: (Math.random() - 0.5) * 10,
			radius: 1 + Math.random() * 1.6,
		}));
	}

	function start() {
		if (running) return;
		running = true;
		lastTime = performance.now();
		raf = requestAnimationFrame(tick);
	}

	function stop() {
		running = false;
		cancelAnimationFrame(raf);
	}

	function tick(now: number) {
		if (!running) return;
		const dt = Math.min((now - lastTime) / 1000, 0.1); // a hidden tab must not jump the physics
		lastTime = now;
		drawFrame(dt);
		raf = requestAnimationFrame(tick);
	}

	function drawFrame(dt: number) {
		if (!canvas) return;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		const width = window.innerWidth;
		const height = window.innerHeight;
		ctx.clearRect(0, 0, width, height);

		// Ripples first: each pushes particles outward, then fades.
		const ringInk = (alpha: number) => `rgba(${ink.r}, ${ink.g}, ${ink.b}, ${alpha})`;
		for (const ripple of ripples) {
			ripple.age += dt;
			const t = ripple.age / RIPPLE_LIFE;
			if (t >= 1) continue;
			const radius = ripple.age * RIPPLE_SPEED;
			const strength = (1 - t) * 220; // px/s of outward push at the ring
			for (const p of particles) {
				const dx = p.x - ripple.x;
				const dy = p.y - ripple.y;
				const dist = Math.hypot(dx, dy) || 1;
				// Particles the ring is passing through get the push.
				const wave = Math.exp(-((dist - radius) ** 2) / (2 * 60 * 60));
				const push = (strength * wave * dt) / dist;
				p.vx += dx * push;
				p.vy += dy * push;
			}
			ctx.beginPath();
			ctx.arc(ripple.x, ripple.y, radius, 0, Math.PI * 2);
			ctx.strokeStyle = ringInk(0.35 * (1 - t));
			ctx.lineWidth = 1.5;
			ctx.stroke();
		}
		ripples = ripples.filter((r) => r.age < RIPPLE_LIFE);

		// Drift, wrap, and the cursor's pull.
		for (const p of particles) {
			p.x += p.vx * dt;
			p.y += p.vy * dt;
			if (p.x < -20) p.x = width + 20;
			if (p.x > width + 20) p.x = -20;
			if (p.y < -20) p.y = height + 20;
			if (p.y > height + 20) p.y = -20;

			// Drag everything gently back to its own drift, so ripples and the
			// swirl do not wind the field up for good.
			p.vx *= 1 - 0.4 * dt;
			p.vy *= 1 - 0.4 * dt;

			if (!pointer) continue;
			const dx = pointer.x - p.x;
			const dy = pointer.y - p.y;
			const dist = Math.hypot(dx, dy) || 1;
			if (dist < SWIRL_RADIUS) {
				// Attract towards a slow orbit: pull inward, push tangentially.
				const pull = (1 - dist / SWIRL_RADIUS) * 26 * dt;
				p.vx += (dx / dist) * pull * 60 * dt + (-dy / dist) * 30 * dt;
				p.vy += (dy / dist) * pull * 60 * dt + (dx / dist) * 30 * dt;
			} else if (dist < REPEL_RADIUS) {
				const push = (1 - (dist - SWIRL_RADIUS) / (REPEL_RADIUS - SWIRL_RADIUS)) * 18 * dt;
				p.vx -= (dx / dist) * push;
				p.vy -= (dy / dist) * push;
			}
		}

		// Links: faint lines between nearby particles, brighter beside the cursor.
		for (let i = 0; i < particles.length; i++) {
			const a = particles[i];
			for (let j = i + 1; j < particles.length; j++) {
				const b = particles[j];
				const dx = a.x - b.x;
				const dy = a.y - b.y;
				const dist = Math.hypot(dx, dy);
				if (dist > LINK_RADIUS) continue;
				const closeness = cursorCloseness(a) + cursorCloseness(b);
				const alpha = (1 - dist / LINK_RADIUS) * (0.12 + closeness * 0.3);
				ctx.beginPath();
				ctx.moveTo(a.x, a.y);
				ctx.lineTo(b.x, b.y);
				ctx.strokeStyle = ringInk(alpha);
				ctx.lineWidth = 1;
				ctx.stroke();
			}
		}

		// Dots: bigger and brighter the closer to the cursor.
		for (const p of particles) {
			const closeness = cursorCloseness(p);
			const radius = p.radius * (1 + closeness * 1.2);
			ctx.beginPath();
			ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
			ctx.fillStyle = ringInk(0.35 + closeness * 0.5);
			ctx.fill();
		}
	}

	/** 0 far away, 1 at the cursor. */
	function cursorCloseness(p: Particle): number {
		if (!pointer) return 0;
		const dist = Math.hypot(pointer.x - p.x, pointer.y - p.y);
		if (dist > REPEL_RADIUS) return 0;
		return 1 - dist / REPEL_RADIUS;
	}
</script>

<div class="layer" aria-hidden="true">
	<div class="blobs">
		<div class="blob one"></div>
		<div class="blob two"></div>
		<div class="blob three"></div>
	</div>
	<canvas bind:this={canvas}></canvas>
</div>

<style>
	.layer {
		position: fixed;
		inset: 0;
		z-index: 0;
		pointer-events: none;
	}

	.blobs {
		position: absolute;
		inset: 0;
		overflow: hidden;
		/* On a light page the tint is faded: dimming it would turn it grey. */
		filter: blur(70px);
		opacity: 0.6;
	}
	/* On a dark page it is dimmed instead, so it stays a glow. */
	:global(.dark) .blobs {
		filter: blur(70px) brightness(0.55);
		opacity: 1;
	}
	.blob {
		position: absolute;
		border-radius: 9999px;
		/* Tinted from the accent, like Glow's tints; --bg-tint-2 is the
		   hue-shifted companion appearance.css derives from it. */
		background: radial-gradient(
			circle,
			color-mix(in srgb, var(--bg-tint) 45%, transparent),
			transparent 70%
		);
		animation: starlight-drift 26s ease-in-out infinite alternate;
	}
	.blob.one {
		width: 60vw;
		height: 50vh;
		top: -12%;
		right: -8%;
	}
	.blob.two {
		width: 55vw;
		height: 55vh;
		bottom: -18%;
		left: 8%;
		background: radial-gradient(
			circle,
			color-mix(in srgb, var(--bg-tint-2) 40%, transparent),
			transparent 70%
		);
		animation-duration: 34s;
		animation-delay: -12s;
	}
	.blob.three {
		width: 45vw;
		height: 45vh;
		bottom: -10%;
		right: 12%;
		background: radial-gradient(
			circle,
			color-mix(in srgb, var(--bg-tint-2) 30%, transparent),
			transparent 70%
		);
		animation-duration: 42s;
		animation-delay: -24s;
	}
	@keyframes starlight-drift {
		from {
			transform: translate3d(0, 0, 0) scale(1);
		}
		to {
			transform: translate3d(4vw, -3vh, 0) scale(1.12);
		}
	}

	canvas {
		position: absolute;
		inset: 0;
	}

	/* The same guard the static patterns get: off under reduced transparency
	   or more contrast (the settings pane says so, in its hint). */
	@media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
		.layer {
			display: none;
		}
	}
	/* Reduced motion: the blobs hold still; the canvas draws one static frame
	   and its loop does not run. */
	@media (prefers-reduced-motion: reduce) {
		.blob {
			animation: none;
		}
	}
</style>
