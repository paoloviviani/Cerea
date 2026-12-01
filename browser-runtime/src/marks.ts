/**
 * Set-of-marks, drawn outside the page.
 *
 * The runtime takes a plain screenshot (nothing added to the page's DOM), and draws each listed
 * control's ref on the picture here, in its own process, from the boxes it read for the snapshot.
 * A page therefore never sees an overlay (no mutation to observe, nothing to restyle or forge), and
 * cannot make a label point at a control it did not draw it on.
 *
 * Pure JavaScript on purpose: `jpeg-js` (pinned) decodes and encodes, the font is a 5x7 bitmap of
 * the characters a ref has (`e`, `c`, digits), and scaling is a box filter. No native module, so
 * the bundle galopin embeds stays one file.
 */

import jpeg from "jpeg-js";

export interface MarkBox {
	ref: string;
	box: { x: number; y: number; width: number; height: number };
}

const GLYPHS: Record<string, string[]> = {
	"0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
	"1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
	"2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
	"3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
	"4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
	"5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
	"6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
	"7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
	"8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
	"9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
	e: ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
	c: ["00000", "00000", "01110", "10000", "10000", "10001", "01110"],
};
const GLYPH_W = 5;
const GLYPH_H = 7;
const RED: [number, number, number] = [225, 29, 72];

export interface Raster {
	width: number;
	height: number;
	/** RGBA, row by row. */
	data: Uint8Array;
}

export function decodeJpeg(bytes: Buffer): Raster {
	const out = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 });
	return { width: out.width, height: out.height, data: out.data };
}

export function encodeJpeg(image: Raster, quality: number): Buffer {
	return Buffer.from(
		jpeg.encode({ width: image.width, height: image.height, data: image.data }, quality).data
	);
}

/** A box filter: each target pixel is the mean of the source pixels it covers. */
export function scaleDown(image: Raster, maxWidth: number): { image: Raster; factor: number } {
	if (image.width <= maxWidth) return { image, factor: 1 };
	const factor = maxWidth / image.width;
	const width = maxWidth;
	const height = Math.max(1, Math.round(image.height * factor));
	const data = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y += 1) {
		const y0 = Math.floor(y / factor);
		const y1 = Math.min(image.height, Math.max(y0 + 1, Math.floor((y + 1) / factor)));
		for (let x = 0; x < width; x += 1) {
			const x0 = Math.floor(x / factor);
			const x1 = Math.min(image.width, Math.max(x0 + 1, Math.floor((x + 1) / factor)));
			let r = 0;
			let g = 0;
			let b = 0;
			let n = 0;
			for (let sy = y0; sy < y1; sy += 1) {
				for (let sx = x0; sx < x1; sx += 1) {
					const i = (sy * image.width + sx) * 4;
					r += image.data[i];
					g += image.data[i + 1];
					b += image.data[i + 2];
					n += 1;
				}
			}
			const o = (y * width + x) * 4;
			data[o] = r / n;
			data[o + 1] = g / n;
			data[o + 2] = b / n;
			data[o + 3] = 255;
		}
	}
	return { image: { width, height, data }, factor };
}

function fillRect(
	img: Raster,
	x: number,
	y: number,
	w: number,
	h: number,
	color: [number, number, number]
): void {
	const x0 = Math.max(0, Math.round(x));
	const y0 = Math.max(0, Math.round(y));
	const x1 = Math.min(img.width, Math.round(x + w));
	const y1 = Math.min(img.height, Math.round(y + h));
	for (let yy = y0; yy < y1; yy += 1) {
		for (let xx = x0; xx < x1; xx += 1) {
			const i = (yy * img.width + xx) * 4;
			img.data[i] = color[0];
			img.data[i + 1] = color[1];
			img.data[i + 2] = color[2];
			img.data[i + 3] = 255;
		}
	}
}

/** The width of a label's text in pixels at a scale. */
export function labelWidth(text: string, scale: number): number {
	return (text.length * (GLYPH_W + 1) - 1) * scale + 4 * scale;
}

function drawLabel(img: Raster, text: string, left: number, bottom: number, scale: number): void {
	const w = labelWidth(text, scale);
	const h = (GLYPH_H + 2) * scale;
	const x = Math.min(Math.max(0, left), Math.max(0, img.width - w));
	const y = Math.min(Math.max(0, bottom - h), Math.max(0, img.height - h));
	fillRect(img, x, y, w, h, RED);
	let cx = x + 2 * scale;
	for (const ch of text) {
		const glyph = GLYPHS[ch];
		if (glyph) {
			for (let row = 0; row < GLYPH_H; row += 1) {
				for (let col = 0; col < GLYPH_W; col += 1) {
					if (glyph[row][col] === "1")
						fillRect(img, cx + col * scale, y + (row + 1) * scale, scale, scale, [255, 255, 255]);
				}
			}
		}
		cx += (GLYPH_W + 1) * scale;
	}
}

/** A box that is on the picture and has an area: the only kind that gets a label. */
export function markable(box: MarkBox["box"], view: { width: number; height: number }): boolean {
	return (
		box.width > 0 &&
		box.height > 0 &&
		box.x + box.width > 0 &&
		box.y + box.height > 0 &&
		box.x < view.width &&
		box.y < view.height
	);
}

/**
 * Draws each box's outline and ref onto a copy of the picture. `factor` maps the boxes (CSS pixels
 * of the viewport) onto the picture.
 */
export function drawMarks(image: Raster, marks: MarkBox[], factor: number): Raster {
	const out: Raster = { width: image.width, height: image.height, data: image.data.slice() };
	const scale = image.width >= 900 ? 2 : 1;
	for (const m of marks) {
		const b = {
			x: m.box.x * factor,
			y: m.box.y * factor,
			width: m.box.width * factor,
			height: m.box.height * factor,
		};
		if (!markable(b, image)) continue;
		const t = 2;
		fillRect(out, b.x, b.y, b.width, t, RED);
		fillRect(out, b.x, b.y + b.height - t, b.width, t, RED);
		fillRect(out, b.x, b.y, t, b.height, RED);
		fillRect(out, b.x + b.width - t, b.y, t, b.height, RED);
		drawLabel(out, m.ref, b.x, b.y, scale);
	}
	return out;
}

/** A plain screenshot (JPEG bytes at the viewport's CSS size) to a marked, scaled JPEG. */
export function markScreenshot(
	plain: Buffer,
	marks: MarkBox[],
	options: { maxWidth?: number; quality?: number }
): Buffer {
	const decoded = decodeJpeg(plain);
	const { image, factor } = scaleDown(decoded, options.maxWidth ?? decoded.width);
	const marked = drawMarks(image, marks, factor);
	return encodeJpeg(marked, options.quality ?? 70);
}
