'use client';

import { useEffect, useRef } from 'react';
import { startRipple } from '@/utils/waterRipple';

// Faint water ripples that follow the mouse, on every page.
// Off on touch screens and for reduced motion.
// The canvas is see-through and on top of the page (z-index 2, .shell is 1), so it can bend pictures.
// It ignores the mouse, so text and links still work.
// The numbers to tune are at the top of utils/waterRipple.ts.
export default function WaterRipple() {
	const canvas = useRef<HTMLCanvasElement>(null);

	useEffect(() => {
		if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
		if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
		return startRipple(canvas.current!);
	}, []);

	return <canvas ref={canvas} aria-hidden="true" className="no-print" style={{ position: 'fixed', top: 0, left: 0, zIndex: 2, pointerEvents: 'none' }} />;
}
