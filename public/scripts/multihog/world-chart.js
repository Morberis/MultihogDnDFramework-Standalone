import { formatDistance } from './distance-units.js';

const svgNS = 'http://www.w3.org/2000/svg';

function draw(parent, tag, attrs, content) {
    const node = document.createElementNS(svgNS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (content) node.textContent = content;
    parent.append(node);
    return node;
}

export function markerLayout(sites, territory, territories = [], party) {
    const marked = sites.filter(site => Number.isFinite(site.x) && (!territory || site.territories.some(row => row.id === territory)));
    const visible = territories.filter(row => !territory || row.id === territory || row.ancestors?.includes(territory));
    const xs = marked.map(site => site.x), ys = marked.map(site => site.y);
    const showParty = party && (!territory || party.territoryIds.includes(territory));
    if (showParty) {
        xs.push(party.x);
        ys.push(party.y);
    }
    for (const { x, y, radius } of visible) {
        xs.push(x - radius, x + radius);
        ys.push(y - radius, y + radius);
    }
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.max(...ys), bottom = Math.min(...ys);
    // ~15% breathing margin around all T1 circles and outer labels inside the 840x460 viewBox.
    const scale = xs.length ? Math.min(580 / (right - left || 1), 305 / (top - bottom || 1)) : 1;
    const project = point => ({ x: 420 + (point.x - (left + right) / 2) * scale, y: 230 - (point.y - (top + bottom) / 2) * scale });
    return { scale, partyPoint: showParty ? project(party) : null,
        points: new Map(marked.map(site => [site.id, { site, ...project(site) }])),
        circles: visible.map(row => ({ ...row, ...project(row), r: row.radius * scale })) };
}

function labelBox(x, y, width, size) {
    const half = Math.max(16, width / 2) + 4;
    return { left: x - half, right: x + half, top: y - size * 0.85 - 2, bottom: y + size * 0.25 + 2 };
}

function overlaps(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function placeLabel(placed, candidates, width, size) {
    let best = null, bestScore = Infinity;
    for (const [cx, cy] of candidates) {
        const box = labelBox(cx, cy, width, size);
        let area = 0;
        for (const other of placed) {
            if (overlaps(box, other)) {
                area += (Math.min(box.right, other.right) - Math.max(box.left, other.left))
                    * (Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top));
            }
        }
        if (!area) {
            placed.push(box);
            return { x: cx, y: cy };
        }
        if (area < bestScore) {
            bestScore = area;
            best = { x: cx, y: cy, box };
        }
    }
    placed.push(best.box);
    return { x: best.x, y: best.y };
}

function bezierPoint(start, c1, c2, end, t) {
    const u = 1 - t;
    const axis = key => u ** 3 * start[key] + 3 * u * u * t * c1[key] + 3 * u * t * t * c2[key] + t ** 3 * end[key];
    return { x: axis('x'), y: axis('y') };
}

export function routeCurvePoints(a, b, { from, to, index = 0, total = 1, id = '', name = '', pairKey = '' } = {}) {
    // Orient tangent and normal canonically by endpoint ID so A->B and B->A share the same perpendicular axis.
    const canonical = String(from) <= String(to);
    const p0 = canonical ? a : b;
    const p1 = canonical ? b : a;
    const length = Math.hypot(p1.x - p0.x, p1.y - p0.y) || 1;
    const nx = (p0.y - p1.y) / length;
    const ny = (p1.x - p0.x) / length;
    const tx = (p1.x - p0.x) / length;
    const ty = (p1.y - p0.y) / length;
    const seedStr = `${id || name || pairKey}:${index}`;
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) h = Math.imul(h ^ seedStr.charCodeAt(i), 16777619);
    const rand1 = ((h >>> 0) % 1000) / 1000;
    const rand2 = (((h >>> 10) ^ h) >>> 0) % 1000 / 1000;
    const spanScale = Math.min(1, length / 140);
    let fanOffset;
    let skew;
    let c1Scale;
    let c2Scale;
    if (total <= 1) {
        fanOffset = (rand1 - 0.5) * 2 * (14 + 18 * spanScale);
        skew = (rand2 - 0.5) * 0.22 * length;
        c1Scale = 0.85 + rand1 * 0.45;
        c2Scale = 0.85 + rand2 * 0.45;
    } else {
        // Spread parallel routes symmetrically around the chord so 2 routes bend to opposite sides
        // and 3+ routes fan out evenly with minimal overlap.
        const step = (total === 2 ? 68 : total === 3 ? 46 : 40) * Math.max(0.6, spanScale);
        const slot = index - (total - 1) / 2;
        fanOffset = slot * step;
        skew = (rand2 - 0.5) * 0.06 * length;
        c1Scale = 0.96 + rand1 * 0.08;
        c2Scale = 0.96 + rand2 * 0.08;
    }
    const c1 = {
        x: p0.x + (p1.x - p0.x) * 0.30 + tx * skew * 0.5 + nx * fanOffset * c1Scale,
        y: p0.y + (p1.y - p0.y) * 0.30 + ty * skew * 0.5 + ny * fanOffset * c1Scale,
    };
    const c2 = {
        x: p0.x + (p1.x - p0.x) * 0.70 - tx * skew * 0.5 + nx * fanOffset * c2Scale,
        y: p0.y + (p1.y - p0.y) * 0.70 - ty * skew * 0.5 + ny * fanOffset * c2Scale,
    };
    const pointAt = progress => bezierPoint(p0, c1, c2, p1, canonical ? progress : 1 - progress);
    const { x: mx, y: my } = pointAt(0.5);
    return { start: p0, end: p1, c1, c2, mx, my, nx, ny, length, fanOffset, pointAt };
}

function drawParty(layer, placed, { x, y }) {
    const label = 'You are here';
    placed.push({ left: x - 16, right: x + 16, top: y - 25, bottom: y + 16 });
    const pos = placeLabel(placed, [[x, y - 34], [x, y + 36], [x + 76, y + 5], [x - 76, y + 5]], label.length * 8.5, 15);
    const group = draw(layer, 'g', { class: 'mh-party', role: 'img', 'aria-label': label });
    draw(group, 'circle', { cx: x, cy: y, r: 13, fill: 'none', stroke: 'currentColor', 'stroke-width': 3 });
    draw(group, 'path', { d: `M${x} ${y - 14} l-8 -11 h16 Z`, fill: 'currentColor' });
    draw(group, 'text', { ...pos, 'text-anchor': 'middle' }, label);
}

function drawTraffic(layer, placed, roads, traffic, curves) {
    const heading = document.createElement('p');
    heading.textContent = traffic.time ? 'Road traffic · ' + traffic.time : 'Road traffic unavailable · Check campaign time';
    roads.prepend(heading);
    let tail = heading;
    const lines = draw(layer, 'g', { class: 'mh-traveler-lines' });
    layer.insertBefore(lines, layer.querySelector('.mh-party, g[role=button]'));
    for (const traveler of traffic.travelers) {
        const road = curves.get(traveler.routeId);
        if (!road) continue;
        const { curve, a, b, route } = road;
        const { forward, progress, name, count, held } = traveler;
        const { x, y } = curve.pointAt(progress);
        const next = curve.pointAt(progress + (forward ? 0.001 : -0.001));
        const angle = Math.atan2(next.y - y, next.x - x) * 180 / Math.PI;
        const label = count > 1 ? name + ' ×' + count : name;
        const detail = document.createElement('p');
        detail.textContent = label + ' · ' + route.name + ' → ' + (forward ? b : a).site.label
            + ' · ' + Math.round(100 * (forward ? progress : 1 - progress)) + '%' + (held ? ' · Stopped with party' : '');
        tail.after(detail);
        tail = detail;
        const group = draw(layer, 'g', { class: 'mh-traveler', role: 'img', 'aria-label': detail.textContent });
        const candidates = [];
        const text = draw(group, 'text', { 'text-anchor': 'middle' }, label);
        const width = Math.max(50, text.getComputedTextLength() + 22);
        for (const sign of forward ? [-1, 1] : [1, -1]) {
            for (const d of [32, 56, 80, 104]) {
                const cx = x + sign * curve.nx * (d + width / 2);
                candidates.push([Math.min(834 - width / 2, Math.max(6 + width / 2, cx)), y + sign * curve.ny * d + 5]);
            }
        }
        const pos = placeLabel(placed, candidates, width, 14);
        draw(lines, 'line', { x1: x, y1: y, x2: pos.x, y2: pos.y - 5, stroke: 'currentColor', opacity: 0.7 });
        draw(group, 'circle', { cx: x, cy: y, r: 5, fill: 'currentColor', stroke: '#17282e', 'stroke-width': 2 });
        draw(group, 'path', { transform: `translate(${pos.x - width / 2 + 9} ${pos.y - 5}) rotate(${angle})`, d: 'M10 0 L-7 -7 L-4 0 L-7 7 Z',
            fill: 'currentColor', stroke: '#17282e', 'stroke-width': 2 });
        text.setAttribute('x', pos.x + 11);
        text.setAttribute('y', pos.y);
    }
    if (traffic.time && tail === heading) heading.textContent += ' · No travelers in view';
}

export function mountWorldChart(root, data, open) {
    root.innerHTML = `<div class="mh-tools"><select aria-label="Territory"><option value="">All territories</option></select>
        <button aria-label="Zoom out">−</button><button aria-label="Zoom in">+</button><button>Recenter</button>
        <span class="mh-tools-toggles">
            <label><input type="checkbox" class="mh-measure"> Measure</label>
            <label><input type="checkbox" class="mh-road-labels"> Route labels</label>
            <label><input type="checkbox" class="mh-color-routes"> Color routes</label>
            ${data.traffic ? '<label><input type="checkbox" class="mh-traffic"> Road traffic (debug)</label>' : ''}
        </span>
        <output aria-live="polite"></output></div>
        <div class="mh-atlas"><svg tabindex="0" role="group" aria-label="World map. Pan with arrow keys. Zoom with plus and minus." viewBox="0 0 840 460">
        <g></g><text x="790" y="38">↑ N</text><path d="M24 426v12m0 -6h80m0 -6v12" stroke="#f9f2d9" stroke-width="2"/><text x="112" y="438" class="scale"></text></svg>
        <section><strong>Sites &amp; directions</strong><div class="places"></div><strong>Routes</strong><div class="roads"></div></section></div>`;
    const svg = root.querySelector('svg'), layer = svg.querySelector('g'), select = root.querySelector('select');
    const measure = root.querySelector('.mh-measure') || root.querySelector('input');
    const roadLabelsToggle = root.querySelector('.mh-road-labels');
    const colorRoutesToggle = root.querySelector('.mh-color-routes');
    const trafficToggle = root.querySelector('.mh-traffic');
    const COLOR_ROUTES_KEY = 'multihog.worldColorRoutes';
    try { if (colorRoutesToggle) colorRoutesToggle.checked = globalThis.localStorage?.getItem(COLOR_ROUTES_KEY) === 'true'; } catch { /* ignore */ }
    const output = root.querySelector('output');
    const places = root.querySelector('.places'), roads = root.querySelector('.roads');
    const territories = new Map(data.sites.flatMap(row => (row.territories || []).map(item => [item.id, item.label])));
    for (const row of data.territories || []) territories.set(row.id, row.label);
    for (const [id, label] of territories) select.add(new Option(label, id));
    let zoom, x, y, scale, points, circles, start, drag;
    function syncRoadLabelVisibility() {
        const show = Boolean(roadLabelsToggle?.checked);
        for (const el of layer.querySelectorAll('text.road')) {
            el.style.display = show ? '' : 'none';
        }
    }
    function transform() {
        layer.setAttribute('transform', 'translate(' + x + ' ' + y + ') scale(' + zoom + ')');
        svg.querySelector('.scale').textContent = points.size || circles.length ? formatDistance(80 / scale / zoom, { precision: 3 }) : '';
        syncRoadLabelVisibility();
    }
    function magnify(step) {
        const next = Math.min(32, Math.max(0.35, zoom * step));
        x = 420 + (x - 420) * next / zoom;
        y = 230 + (y - 230) * next / zoom;
        zoom = next;
        transform();
    }
    function choose(site) {
        if (!measure.checked) return open(site);
        if (!points.has(site.id)) return;
        if (!start) {
            start = site;
            output.textContent = 'From ' + site.label + ' · choose another marker';
        } else {
            const distance = Math.hypot(site.x - start.x, site.y - start.y);
            output.textContent = start.label + ' → ' + site.label + ' · ' + formatDistance(distance, { decimals: 2 }) + ' direct';
            start = null;
        }
    }
    function reset() {
        zoom = 1;
        x = y = 0;
        render();
    }
    function render() {
        start = null;
        let partyPoint;
        ({ points, scale, circles, partyPoint } = markerLayout(data.sites, select.value, data.territories, data.party));
        layer.replaceChildren();
        roads.replaceChildren();
        places.replaceChildren();
        output.textContent = points.size ? '' : (circles.length ? 'Open country — no sites located yet' : 'No sites located yet');
        transform();
        const placed = [];
        for (const point of points.values()) {
            placed.push({ left: point.x - 11, right: point.x + 11, top: point.y - 11, bottom: point.y + 11 });
        }
        for (const { id, label, x, y, r, radius, estimated } of circles) {
            const hue = 155 + (Array.from(id).reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) % 127, 0) * 47 % 127);
            const color = `hsl(${hue} 57% 72%)`;
            const ring = draw(layer, 'circle', { cx: x, cy: y, r, stroke: color, fill: color,
                'fill-opacity': 0.1, 'stroke-opacity': 0.8, 'stroke-width': 1.5, 'stroke-dasharray': estimated ? '6 4' : 'none' });
            draw(ring, 'title', {}, label + ' · ' + (estimated ? 'estimated ' : '') + 'radius ' + formatDistance(radius));
        }
        const pairTotals = new Map();
        for (const route of data.routes) {
            const a = points.get(route.from), b = points.get(route.to);
            if (!a || !b) continue;
            const key = [route.from, route.to].sort().join('/');
            pairTotals.set(key, (pairTotals.get(key) || 0) + 1);
        }
        const pairs = new Map();
        const trafficCurves = new Map();
        const roadLabels = [];
        const useColors = colorRoutesToggle?.checked === true;
        let routeColorIndex = 0;
        for (const route of data.routes) {
            const a = points.get(route.from), b = points.get(route.to);
            if (select.value && (!a || !b)) continue;
            // Golden-angle hue spacing keeps neighboring and parallel routes visually distinct.
            const routeColor = useColors
                ? `hsl(${Math.round((routeColorIndex * 137.508) % 360)} 72% 68%)`
                : '#c4a66a';
            routeColorIndex++;
            const note = document.createElement('p');
            note.textContent = a && b ? [route.name, formatDistance(route.distance), a.site.label + ' → ' + b.site.label, route.learned].filter(Boolean).join(' · ') : route.learned;
            if (useColors) {
                note.style.borderLeft = `3px solid ${routeColor}`;
                note.style.paddingLeft = '8px';
            }
            if (note.textContent) roads.append(note);
            if (!a || !b) continue;
            const key = [route.from, route.to].sort().join('/');
            const count = pairs.get(key) || 0;
            const total = pairTotals.get(key) || 1;
            pairs.set(key, count + 1);
            const curve = routeCurvePoints(a, b, {
                from: route.from,
                to: route.to,
                index: count,
                total,
                id: route.id,
                name: route.name,
                pairKey: key,
            });
            if (partyPoint && route.id && route.id === data.party.routeId) partyPoint = curve.pointAt(data.party.progress);
            if (trafficToggle?.checked) trafficCurves.set(route.id, { curve, a, b, route });
            const d = `M ${curve.start.x} ${curve.start.y} C ${curve.c1.x} ${curve.c1.y} ${curve.c2.x} ${curve.c2.y} ${curve.end.x} ${curve.end.y}`;
            const pathEl = draw(layer, 'path', { d, stroke: routeColor, fill: 'none', 'stroke-width': count === 0 ? 2.2 : 1.7,
                'stroke-linecap': 'round', 'stroke-opacity': count === 0 ? 0.95 : 0.85, class: 'mh-route-path' });
            draw(pathEl, 'title', {}, [route.name, formatDistance(route.distance), a.site.label + ' → ' + b.site.label].filter(Boolean).join(' · '));
            roadLabels.push({ text: route.name + ' · ' + formatDistance(route.distance), mx: curve.mx, my: curve.my, nx: curve.nx, ny: curve.ny, a, b, length: curve.length });
        }
        if (partyPoint) drawParty(layer, placed, partyPoint);
        for (const site of data.sites) {
            const point = points.get(site.id);
            if (select.value && !point) continue;
            const button = document.createElement('button');
            button.textContent = site.label + ' · ' + site.state;
            button.onclick = () => choose(site);
            places.append(button);
            if (site.learned) {
                const note = document.createElement('p');
                note.textContent = site.learned;
                places.append(note);
            }
            if (!point) continue;
            const group = draw(layer, 'g', { role: 'button', tabindex: 0, 'aria-label': button.textContent });
            group.onclick = button.onclick;
            group.onkeydown = event => {
                if (['Enter', ' '].includes(event.key)) { event.preventDefault(); choose(site); }
            };
            const { x, y } = point;
            draw(group, 'circle', { cx: x, cy: y, r: 8, stroke: '#96ead7', 'stroke-width': 3, fill: site.state === 'visited' ? '#96ead7' : '#17282e' });
            const candidates = [];
            for (const dy of [-20, 30, -34, 44, -52, 62]) candidates.push([x, y + dy]);
            for (const dx of [26, -26, 44, -44]) candidates.push([x + dx, y - 10], [x + dx, y + 18]);
            const pos = placeLabel(placed, candidates, site.label.length * 8.2, 14);
            draw(group, 'text', { x: pos.x, y: pos.y, 'text-anchor': 'middle', class: 'mh-site-label' }, site.label);
        }
        if (trafficToggle?.checked) drawTraffic(layer, placed, roads, data.traffic, trafficCurves);
        for (const { text, mx, my, nx, ny, a, b, length } of roadLabels) {
            const tx = (b.x - a.x) / length, ty = (b.y - a.y) / length;
            // Nudge away from the midpoint along the normal vector instead of stamping dead-center.
            const candidates = [[mx + nx * 14, my + ny * 14], [mx - nx * 14, my - ny * 14]];
            for (const d of [26, -26, 42, -42, 60, -60]) candidates.push([mx + nx * d, my + ny * d + 4]);
            for (const frac of [-0.22, 0.22]) {
                const shift = frac * length;
                candidates.push([mx + tx * shift + nx * 14, my + ty * shift + ny * 14]);
            }
            const pos = placeLabel(placed, candidates, text.length * 5.6, 10);
            draw(layer, 'text', { x: pos.x, y: pos.y, 'text-anchor': 'middle', class: 'road' }, text);
        }
        syncRoadLabelVisibility();
        for (const { label, x, y, r } of circles) {
            const candidates = [
                [x, y - r - 9], [x, y - r - 29], [x, y - r + 20],
                [x, y + r + 19], [x, y + r + 39], [x, y + r - 10],
                [x, y - r - 49], [x, y + r + 59],
            ];
            const pos = placeLabel(placed, candidates, label.length * 9.6, 16);
            draw(layer, 'text', { x: pos.x, y: pos.y, class: 'territory', 'text-anchor': 'middle' }, label);
        }
    }
    select.onchange = reset;
    if (trafficToggle) trafficToggle.onchange = render;
    measure.onchange = () => { start = null; output.textContent = ''; };
    if (roadLabelsToggle) roadLabelsToggle.onchange = syncRoadLabelVisibility;
    if (colorRoutesToggle) {
        colorRoutesToggle.onchange = () => {
            try { globalThis.localStorage?.setItem(COLOR_ROUTES_KEY, String(colorRoutesToggle.checked)); } catch { /* ignore */ }
            reset();
        };
    }
    const [minus, plus, center] = root.querySelectorAll('button');
    minus.onclick = () => magnify(0.8);
    plus.onclick = () => magnify(1.25);
    center.onclick = reset;
    svg.onkeydown = event => {
        if (event.key === '+' || event.key === '=') magnify(1.25);
        else if (event.key === '-') magnify(0.8);
        else if (event.key.startsWith('Arrow')) {
            event.preventDefault();
            x += ({ ArrowLeft: 35, ArrowRight: -35 })[event.key] || 0;
            y += ({ ArrowUp: 35, ArrowDown: -35 })[event.key] || 0;
            transform();
        }
    };
    svg.onpointerdown = event => {
        if (event.target.closest('[role=button]')) return;
        drag = [event.clientX, event.clientY, x, y];
        svg.setPointerCapture(event.pointerId);
    };
    svg.onpointermove = event => {
        if (!drag) return;
        const ratio = 1 / svg.getScreenCTM().a;
        x = drag[2] + (event.clientX - drag[0]) * ratio;
        y = drag[3] + (event.clientY - drag[1]) * ratio;
        transform();
    };
    svg.onlostpointercapture = () => { drag = null; };
    reset();
}
