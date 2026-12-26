// Regenerate the Desktop icon set from the owner artwork (dtudy.jpeg).
//
// The source JPEG has a rounded dark square on a white background. Icons
// ship with baked transparency on all platforms (matching the previous
// design), so the outer white corners are converted to transparency and
// decontaminated before resizing. The enclosed light logo is untouched.
//
//   build/icon.ico  — Windows (.ico with 16/24/32/48/64/128/256 PNG entries)
//   build/icon.png  — Linux (512×512; AppImage/deb/desktop entry)
//   build/icon.icns — macOS (full 16→1024 set as PNG chunks)
//   app/icon.png    — Next.js web/app icon (replaces the old app/icon.svg)
//
// Committed outputs; rerun only when the artwork changes:
//   node scripts/make-icons.mjs
import sharp from "sharp";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sourcePath = path.join(root, "dtudy.jpeg");

/** Decode dtudy.jpeg and turn the outer white corner background into alpha. */
async function transparentSource() {
	const { data, info } = await sharp(sourcePath).removeAlpha().raw().toBuffer({ resolveWithObject: true });
	const { width, height, channels } = info;
	if (channels !== 3) throw new Error(`expected RGB JPEG, got ${channels} channels`);
	const pixels = width * height;
	const luminance = (index) => (data[index * 3] + data[index * 3 + 1] + data[index * 3 + 2]) / 3;

	// Flood-fill the white background from the four corners. The dark square
	// completely encloses the light logo, so the fill cannot reach it. A low
	// threshold includes the antialiased edge pixels without entering the
	// near-black shape interior.
	const outer = new Uint8Array(pixels);
	const queue = new Int32Array(pixels);
	let head = 0;
	let tail = 0;
	const threshold = 40;
	const visit = (index) => {
		if (outer[index] || luminance(index) <= threshold) return;
		outer[index] = 1;
		queue[tail++] = index;
	};
	visit(0);
	visit(width - 1);
	visit((height - 1) * width);
	visit(height * width - 1);
	while (head < tail) {
		const index = queue[head++];
		const x = index % width;
		const y = (index - x) / width;
		if (x > 0) visit(index - 1);
		if (x + 1 < width) visit(index + 1);
		if (y > 0) visit(index - width);
		if (y + 1 < height) visit(index + width);
	}

	// Sample the shape's dark background at the top-center edge; the edge
	// antialiasing is white blended over this colour.
	const darkIndex = (width >> 1) * 3;
	const dark = [data[darkIndex], data[darkIndex + 1], data[darkIndex + 2]];
	const darkLuminance = (dark[0] + dark[1] + dark[2]) / 3;
	const rgba = Buffer.alloc(pixels * 4);
	for (let index = 0; index < pixels; index++) {
		const target = index * 4;
		if (outer[index]) {
			const alpha = Math.max(0, Math.min(1, (255 - luminance(index)) / (255 - darkLuminance)));
			rgba[target] = dark[0];
			rgba[target + 1] = dark[1];
			rgba[target + 2] = dark[2];
			rgba[target + 3] = Math.round(alpha * 255);
		} else {
			const origin = index * 3;
			rgba[target] = data[origin];
			rgba[target + 1] = data[origin + 1];
			rgba[target + 2] = data[origin + 2];
			rgba[target + 3] = 255;
		}
	}
	return sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

const source = await transparentSource();
const pngCache = new Map();
const png = async (size) => {
	if (!pngCache.has(size)) {
		pngCache.set(size, await sharp(source).resize(size, size, { fit: "fill" }).png().toBuffer());
	}
	return pngCache.get(size);
};

// ---- build/icon.ico: ICONDIR + PNG entries ------------------------------
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const icoPngs = await Promise.all(ICO_SIZES.map(png));
const header = Buffer.alloc(6 + ICO_SIZES.length * 16);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(ICO_SIZES.length, 4);
let offset = header.length;
ICO_SIZES.forEach((size, i) => {
	const entry = 6 + i * 16;
	header.writeUInt8(size === 256 ? 0 : size, entry); // 0 encodes 256
	header.writeUInt8(size === 256 ? 0 : size, entry + 1);
	header.writeUInt8(0, entry + 2); // colors
	header.writeUInt8(0, entry + 3); // reserved
	header.writeUInt16LE(1, entry + 4); // planes
	header.writeUInt16LE(32, entry + 6); // bpp
	header.writeUInt32LE(icoPngs[i].length, entry + 8);
	header.writeUInt32LE(offset, entry + 12);
	offset += icoPngs[i].length;
});
const ico = Buffer.concat([header, ...icoPngs]);
writeFileSync(path.join(root, "build", "icon.ico"), ico);
console.log(`build/icon.ico  ${ICO_SIZES.join("/")} — ${(ico.length / 1024).toFixed(1)} KB`);

// ---- build/icon.png: the Linux icon -------------------------------------
const png512 = await png(512);
writeFileSync(path.join(root, "build", "icon.png"), png512);
console.log(`build/icon.png  512×512 — ${(png512.length / 1024).toFixed(1)} KB`);
writeFileSync(path.join(root, "app", "icon.png"), png512);
console.log(`app/icon.png    512×512 — ${(png512.length / 1024).toFixed(1)} KB`);

// ---- build/icon.icns: PNG-backed macOS icon chunks ----------------------
const icnsPngs = [];
const types = [
	["icp4", 16], ["icp5", 32], ["icp6", 64],
	["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024],
	["ic11", 32], ["ic12", 64], ["ic13", 256], ["ic14", 512],
];
for (const [type, size] of types) {
	const image = await png(size);
	const chunk = Buffer.alloc(8 + image.length);
	chunk.write(type, 0, 4, "ascii");
	chunk.writeUInt32BE(chunk.length, 4);
	image.copy(chunk, 8);
	icnsPngs.push(chunk);
}
const icnsBody = Buffer.concat(icnsPngs);
const icnsHeader = Buffer.alloc(8);
icnsHeader.write("icns", 0, 4, "ascii");
icnsHeader.writeUInt32BE(8 + icnsBody.length, 4);
const icns = Buffer.concat([icnsHeader, icnsBody]);
writeFileSync(path.join(root, "build", "icon.icns"), icns);
console.log(`build/icon.icns ${types.map(([, size]) => size).join("/")} — ${(icns.length / 1024).toFixed(1)} KB`);
