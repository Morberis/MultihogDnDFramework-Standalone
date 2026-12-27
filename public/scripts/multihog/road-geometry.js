// Progress is a fraction of mapped length. The route's travel distance can
// be longer (unmapped switchbacks, grades) and still controls mileage and time.
export function roadGeometry(a, b, waypoints = []) {
    const points = [a, ...waypoints, b];
    const segments = [];
    let length = 0;
    for (let i = 1; i < points.length; i++) {
        const start = points[i - 1];
        const dx = points[i].x - start.x, dy = points[i].y - start.y;
        const span = Math.hypot(dx, dy);
        if (!span) continue;
        segments.push({ start, dx, dy, span, offset: length });
        length += span;
    }
    const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
    function pointAt(progress) {
        if (progress <= 0) return { x: a.x, y: a.y };
        if (progress >= 1 || !length) return { x: b.x, y: b.y };
        const along = progress * length;
        const s = segments.find(row => row.offset + row.span >= along);
        const t = (along - s.offset) / s.span;
        return { x: s.start.x + t * s.dx, y: s.start.y + t * s.dy };
    }
    // Restrict to a journey's remaining path when projecting a future pass.
    function nearest(point, low = 0, high = 1) {
        let progress = low;
        let distance = Infinity;
        for (const { start, dx, dy, span, offset } of segments) {
            const min = Math.max(0, low * length - offset);
            const max = Math.min(span, high * length - offset);
            if (max < min) continue;
            const along = clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / span, min, max);
            const gap = Math.hypot(point.x - start.x - dx * along / span, point.y - start.y - dy * along / span);
            if (gap < distance) {
                distance = gap;
                progress = (offset + along) / length;
            }
        }
        const position = pointAt(progress);
        return { position, progress, distance: Math.hypot(point.x - position.x, point.y - position.y) };
    }
    return { points, pointAt, nearest, length };
}
