// Water ripples that follow the mouse. A plain WebGL2 version of jquery.ripples by Pim Schreurs (MIT),
// https://github.com/sirxemic/jquery.ripples. Same wave math, no jQuery, thicker and fainter.
//
// How it works: a small grid holds the water's height (red) and speed (green). Three shaders:
//   DROP   pushes a bump into the grid where the mouse is
//   UPDATE pulls each cell toward its neighbors, which makes the bump travel out as a ring
//   RENDER bends the background noise by the water's slope, and adds a highlight on one side
//   PHOTO  draws a bent copy of each <img> on screen, right over the real one
// WebGL can't read and write one texture at once, so there are two and we swap them.
//
// At the strengths below, a mouse move has no visible highlight. Nearly all of what you see is the bend.
//
// The canvas is see-through and sits on top of the page. Over the background it only draws the CHANGE
// bending makes to .bg-noise: (shifted noise - noise in place). Over photos it draws the bent photo.
// Text and video are not bent, they just get the faint speckle on top.

const GRID = 256;          // water cells along the longer side of the window
const SIZE = 30;           // radius of a mouse-move drop, CSS px
const MOVE = 0.00017;      // height of a drop while the mouse moves
const CLICK = 0.025;       // height of a click's drop
const DAMPING = 0.995;     // speed kept per step. Closer to 1 = rings last longer
const SHINE = 0.05;        // brightness of the highlight
const BEND = 0.03;         // how far the noise shifts, as a fraction of the window
const PHOTO_BEND = 1 / 3;  // photos bend this much of BEND
const DITHERED_BEND = 1 / 2; // dithered pictures (<Hero>, <IkedaImage>) bend this much of BEND
const STEPS = Math.ceil(Math.log(0.01) / Math.log(DAMPING)); // steps until we call the water flat (~15s)

const VERTEX = `#version 300 es
in vec2 pos;
out vec2 uv;
void main() { uv = pos * 0.5 + 0.5; gl_Position = vec4(pos, 0.0, 1.0); }`;

const HEAD = `#version 300 es
precision highp float;
uniform sampler2D water;
in vec2 uv;
out vec4 color;
`;

const DROP = HEAD + `
uniform vec2 center; // in grid cells
uniform float radius, strength;
void main() {
	vec4 info = texture(water, uv);
	float drop = max(0.0, 1.0 - length(gl_FragCoord.xy - center) / radius);
	info.r += (0.5 - cos(drop * 3.14159265) * 0.5) * strength;
	color = info;
}`;

// Thick water. Each cell's speed is pulled halfway toward its neighbors' speed (the 0.5).
// The height pull is 1.0, where plain water uses 2.0.
// These two go together. Change one alone and the simulation goes unstable.
const UPDATE = HEAD + `
void main() {
	vec2 d = 1.0 / vec2(textureSize(water, 0));
	vec4 info = texture(water, uv);
	// average of the four neighbors: .x is height, .y is speed
	vec2 average = 0.25 * (
		texture(water, uv - vec2(d.x, 0.0)).rg + texture(water, uv + vec2(d.x, 0.0)).rg +
		texture(water, uv - vec2(0.0, d.y)).rg + texture(water, uv + vec2(0.0, d.y)).rg);
	info.g = mix(info.g, average.y, 0.5);
	info.g += (average.x - info.r) * 1.0;
	info.g *= float(${DAMPING});
	info.r += info.g;
	color = info;
}`;

// shared by the two shaders that draw to the screen, so they can't drift apart
const SCREEN = HEAD + `
uniform sampler2D noise;
uniform float height, reach, dpr; // window height and bend distance in CSS px, and screen pixels per CSS px
uniform float tile, faint; // from .bg-noise in the CSS: size of one noise tile in CSS px, and its opacity
uniform vec3 page;         // the page color, from --bg
vec2 p;       // this pixel, CSS px, top-left origin like the page
vec2 offset;  // slope of the water here, length 0..1
float light;  // highlight
void readWater() {
	vec2 d = 1.0 / vec2(textureSize(water, 0));
	float level = texture(water, uv).r;
	vec2 slope = vec2(texture(water, uv + vec2(d.x, 0.0)).r, texture(water, uv + vec2(0.0, d.y)).r) - level;
	offset = slope / length(vec3(slope, 1.0 / ${GRID}.0));
	light = pow(max(0.0, dot(offset, normalize(vec2(-0.6, 1.0)))), 4.0) * float(${SHINE});
	p = vec2(gl_FragCoord.x / dpr, height - gl_FragCoord.y / dpr);
}
vec2 bentFrom() { return p + vec2(offset.x, -offset.y) * reach; } // where this pixel borrows its color
float grain(vec2 at) { return texture(noise, at / tile).r; }
`;

const RENDER = SCREEN + `
void main() {
	readWater();
	float change = (grain(bentFrom()) - grain(p)) * faint + light;
	// brighter = see-through white. Darker = see-through black.
	color = change > 0.0 ? vec4(change) : vec4(0.0, 0.0, 0.0, -change / page.r);
}`;

const PHOTO = SCREEN + `
uniform sampler2D photo;
uniform vec4 box;      // where the whole picture sits: x, y, width, height
uniform vec4 frame;    // the <img> element, which may crop it
uniform float opacity;
uniform bool circle;
uniform bool darkened; // white slides that the page flips dark with a CSS filter (see blog/beamhalo/page.tsx)
uniform vec3 ring;     // an SVG circle drawn over the picture: center x, y, radius. Radius 0 = none
// CSS hue-rotate(180deg), written out. GLSL lists a matrix column by column.
const mat3 HUE180 = mat3(-0.574, 0.426, 0.426,  1.430, 0.430, 1.430,  0.144, 0.144, -0.856);
void main() {
	readWater();
	if (circle && length((p - frame.xy) / frame.zw * 2.0 - 1.0) > 1.0) discard;
	// leave a gap so the real ring shows through. It doesn't bend.
	if (ring.z > 0.0 && abs(length(p - ring.xy) - ring.z) < 5.0) discard;
	vec4 texel = texture(photo, (bentFrom() - box.xy) / box.zw);
	// what shows through a see-through or faded picture: the page color with bent noise on it.
	// Wrong if the picture sits on a panel of another color.
	vec3 behind = mix(page, vec3(grain(bentFrom())), faint);
	// texel.rgb is already multiplied by texel.a (see bindPhoto)
	vec3 bent = behind * (1.0 - texel.a * opacity) + texel.rgb * opacity;
	// same as the CSS: filter: invert(1) hue-rotate(180deg); mix-blend-mode: lighten
	if (darkened) bent = max(behind, clamp(HUE180 * (1.0 - bent), 0.0, 1.0));
	// fade in with the slope, so still water shows the real <img> untouched
	float alpha = smoothstep(0.0, 0.03, length(offset));
	color = vec4((bent + light) * alpha, alpha);
}`;

// Starts the effect on a full-window canvas. Returns a function that stops it.
// Does nothing if the browser can't render to float textures. Doesn't handle a lost WebGL context.
export function startRipple(canvas: HTMLCanvasElement) {
	const gl = canvas.getContext('webgl2', { antialias: false });
	if (!gl || !(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) return;

	function makeProgram(fragment: string) {
		const program = gl!.createProgram();
		for (const [type, source] of [[gl!.VERTEX_SHADER, VERTEX], [gl!.FRAGMENT_SHADER, fragment]] as const) {
			const shader = gl!.createShader(type)!;
			gl!.shaderSource(shader, source);
			gl!.compileShader(shader);
			if (!gl!.getShaderParameter(shader, gl!.COMPILE_STATUS)) console.error(gl!.getShaderInfoLog(shader));
			gl!.attachShader(program, shader);
		}
		gl!.bindAttribLocation(program, 0, 'pos');
		gl!.linkProgram(program);
		return program;
	}
	// The noise layer and page color are set in the CSS (.bg-noise, --bg). Read them here so there's one
	// place to change them. Read once, so changing them live needs a reload.
	const layer = document.querySelector('.bg-noise');
	if (!layer) return;
	const css = getComputedStyle(layer);
	const noiseUrl = css.backgroundImage.match(/url\("?([^")]+)"?\)/)?.[1];
	if (!noiseUrl) return;
	const probe = document.createElement('div'); // easiest way to turn var(--bg) into numbers
	probe.style.background = 'var(--bg)';
	document.body.appendChild(probe); // appendChild: the Cloudflare types hijack .append
	const page = getComputedStyle(probe).backgroundColor.match(/[\d.]+/g)!.slice(0, 3).map((v) => Number(v) / 255);
	probe.remove();

	const drop = makeProgram(DROP);
	const update = makeProgram(UPDATE);
	const render = makeProgram(RENDER);
	const photo = makeProgram(PHOTO);
	const loc = (program: WebGLProgram, name: string) => gl.getUniformLocation(program, name);

	// one big triangle that covers the screen
	gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

	const water = [0, 1].map(() => {
		const texture = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		return { texture, buffer: gl.createFramebuffer() };
	});

	// the same noise image .bg-noise uses, on texture slot 1. Slot 0 stays the water.
	// Until it loads there's just no bend.
	const noise = new Image();
	noise.onload = () => {
		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, noise);
		// repeat is the default. NEAREST keeps the squares hard
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
		gl.activeTexture(gl.TEXTURE0);
	};
	noise.src = noiseUrl;
	for (const program of [render, photo]) {
		gl.useProgram(program);
		gl.uniform1i(loc(program, 'noise'), 1);
		gl.uniform1f(loc(program, 'tile'), parseFloat(css.backgroundSize));
		gl.uniform1f(loc(program, 'faint'), Number(css.opacity));
		gl.uniform3f(loc(program, 'page'), page[0], page[1], page[2]);
	}
	gl.uniform1i(loc(photo, 'photo'), 2);
	const photos = new Map<string, WebGLTexture>(); // one texture per picture, made the first time it's needed

	let width = 0, height = 0, cell = 1, dpr = 1; // window size, CSS px per water cell, screen px per CSS px
	let frame = 0, last = 0, owed = 0;   // owed = simulation steps not run yet
	let left = 0;                        // steps until the water counts as flat again

	// (re)make the two water textures, flat
	function flatten() {
		for (const { texture, buffer } of water) {
			gl!.bindTexture(gl!.TEXTURE_2D, texture);
			gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA16F, Math.ceil(width / cell), Math.ceil(height / cell), 0, gl!.RGBA, gl!.HALF_FLOAT, null);
			gl!.bindFramebuffer(gl!.FRAMEBUFFER, buffer);
			gl!.framebufferTexture2D(gl!.FRAMEBUFFER, gl!.COLOR_ATTACHMENT0, gl!.TEXTURE_2D, texture, 0);
		}
	}

	function resize() {
		// full screen resolution, or bent photos look blurry next to the real ones
		const ratio = Math.min(window.devicePixelRatio, 2);
		if (width === window.innerWidth && height === window.innerHeight && dpr === ratio) return;
		width = window.innerWidth;
		height = window.innerHeight;
		dpr = ratio;
		canvas.width = width * dpr;
		canvas.height = height * dpr;
		canvas.style.width = `${width}px`;
		canvas.style.height = `${height}px`;
		cell = Math.max(width, height) / GRID;
		flatten();
	}

	// run one shader over the whole target, reading water[0]
	function pass(program: WebGLProgram, target: WebGLFramebuffer | null) {
		gl!.bindFramebuffer(gl!.FRAMEBUFFER, target);
		if (target) gl!.viewport(0, 0, Math.ceil(width / cell), Math.ceil(height / cell));
		else gl!.viewport(0, 0, canvas.width, canvas.height);
		gl!.bindTexture(gl!.TEXTURE_2D, water[0].texture);
		gl!.useProgram(program);
		gl!.drawArrays(gl!.TRIANGLES, 0, 3);
		if (target) water.reverse(); // what we just wrote is now water[0]
	}

	// binds the picture's texture on slot 2, uploading it the first time
	function bindPhoto(img: HTMLImageElement) {
		gl!.activeTexture(gl!.TEXTURE2);
		const known = photos.get(img.currentSrc);
		if (known) {
			gl!.bindTexture(gl!.TEXTURE_2D, known);
		} else {
			const texture = gl!.createTexture();
			gl!.bindTexture(gl!.TEXTURE_2D, texture);
			// premultiply alpha before the mipmap shrinks the picture, so see-through pixels
			// don't drag the color toward black
			gl!.pixelStorei(gl!.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
			gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA, gl!.RGBA, gl!.UNSIGNED_BYTE, img);
			gl!.pixelStorei(gl!.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
			gl!.generateMipmap(gl!.TEXTURE_2D);
			gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MIN_FILTER, gl!.LINEAR_MIPMAP_LINEAR);
			gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_S, gl!.CLAMP_TO_EDGE);
			gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_T, gl!.CLAMP_TO_EDGE);
			photos.set(img.currentSrc, texture);
		}
		gl!.activeTexture(gl!.TEXTURE0);
	}

	// Redraw every <img> on screen, bent. Positions are read fresh each frame, so it follows scrolling
	// but trails fast scrolling by a frame. That's a layout read per image per frame while ripples run.
	// Fine for a handful of images. A page with hundreds would need a smarter list.
	// Breaks on: rotated images, rounded corners other than a full circle, images from another website,
	// and any CSS filter or blend mode except the one "darkened" copies.
	function drawPhotos() {
		gl!.useProgram(photo);
		gl!.uniform1f(loc(photo, 'height'), height);
		gl!.uniform1f(loc(photo, 'dpr'), dpr);
		gl!.enable(gl!.SCISSOR_TEST); // only touch the pixels inside each picture

		for (const img of document.images) {
			if (!img.complete || !img.naturalWidth) continue;
			const r = img.getBoundingClientRect();
			const left = Math.max(r.left, 0), right = Math.min(r.right, width);
			const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, height);
			if (right <= left || bottom <= top) continue; // off screen
			// something else is on top (a popup, the sticky sidebar). Only checks the middle.
			if (document.elementFromPoint((left + right) / 2, (top + bottom) / 2) !== img) continue;

			// where the picture itself lands inside the element, per CSS object-fit and object-position
			const style = getComputedStyle(img);
			let w = r.width, h = r.height;
			if (style.objectFit === 'contain' || style.objectFit === 'cover') {
				const pick = style.objectFit === 'contain' ? Math.min : Math.max;
				const scale = pick(r.width / img.naturalWidth, r.height / img.naturalHeight);
				w = img.naturalWidth * scale;
				h = img.naturalHeight * scale;
			}
			const [px, py] = style.objectPosition.split(' ').map((v) => parseFloat(v) / 100);
			const x = r.left + (r.width - w) * px;
			const y = r.top + (r.height - h) * py;

			// the part you can actually see: inside both the element and the picture
			const x0 = Math.max(left, x), x1 = Math.min(right, x + w);
			const y0 = Math.max(top, y), y1 = Math.min(bottom, y + h);
			gl!.scissor(Math.round(x0 * dpr), Math.round((height - y1) * dpr), Math.round((x1 - x0) * dpr), Math.round((y1 - y0) * dpr));

			// the dithered pictures (<Hero>, <IkedaImage>) mark themselves with data-ripple="dithered"
			const bend = BEND * (img.dataset.ripple === 'dithered' ? DITHERED_BEND : PHOTO_BEND);
			gl!.uniform1f(loc(photo, 'reach'), bend * Math.max(width, height));
			const mark = img.parentElement!.querySelector('circle')?.getBoundingClientRect();
			bindPhoto(img);
			gl!.uniform1i(loc(photo, 'darkened'), style.filter === 'invert(1) hue-rotate(180deg)' ? 1 : 0);
			gl!.uniform3f(loc(photo, 'ring'), mark ? mark.x + mark.width / 2 : 0, mark ? mark.y + mark.height / 2 : 0, mark ? mark.width / 2 : 0);
			gl!.uniform4f(loc(photo, 'box'), x, y, w, h);
			gl!.uniform4f(loc(photo, 'frame'), r.left, r.top, r.width, r.height);
			gl!.uniform1f(loc(photo, 'opacity'), Number(style.opacity));
			gl!.uniform1i(loc(photo, 'circle'), style.borderRadius === '50%' ? 1 : 0);
			pass(photo, null);
		}
		gl!.disable(gl!.SCISSOR_TEST);
	}

	function draw(now: number) {
		frame = 0;
		resize();
		// always 60 steps a second, so rings don't move twice as fast on a 120Hz screen
		owed += Math.min((now - last) * 0.06, 4);
		last = now;
		for (; owed >= 1; owed--) {
			if (left > 0) {
				pass(update, water[1].buffer);
				if (--left === 0) flatten(); // stop on perfectly still water
			}
		}
		gl!.useProgram(render);
		gl!.uniform1f(loc(render, 'height'), height);
		gl!.uniform1f(loc(render, 'reach'), BEND * Math.max(width, height));
		gl!.uniform1f(loc(render, 'dpr'), dpr);
		pass(render, null);
		drawPhotos();
		if (left > 0) redraw();
	}

	function redraw() {
		if (frame) return;
		if (left === 0) last = performance.now(); // waking up: don't count the idle time
		frame = requestAnimationFrame(draw);
	}

	function addDrop(event: PointerEvent, radius: number, strength: number) {
		resize();
		gl!.useProgram(drop);
		gl!.uniform2f(loc(drop, 'center'), event.clientX / cell, (height - event.clientY) / cell);
		gl!.uniform1f(loc(drop, 'radius'), radius / cell);
		gl!.uniform1f(loc(drop, 'strength'), strength);
		pass(drop, water[1].buffer);
		redraw();
		left = STEPS; // after redraw(), which checks for 0
	}

	const move = (event: PointerEvent) => addDrop(event, SIZE, MOVE);
	const down = (event: PointerEvent) => addDrop(event, SIZE * 1.5, CLICK);

	window.addEventListener('pointermove', move);
	window.addEventListener('pointerdown', down);
	window.addEventListener('resize', redraw);

	return () => {
		cancelAnimationFrame(frame);
		frame = 0;
		noise.onload = null;
		window.removeEventListener('pointermove', move);
		window.removeEventListener('pointerdown', down);
		window.removeEventListener('resize', redraw);
	};
}
