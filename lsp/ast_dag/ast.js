"use strict";

const model_colors = [
    "#7FC8F8", "#FFB26B", "#8FD694", "#C9A7EB", "#FF8FA3",
    "#6FD6D0", "#F2D25C", "#A5B4FC", "#F4A6D7", "#B8D96B",
];
const HUB_COLOR = "#FFE3B3";
const EDGE_COLOR = "#7f96ba";
const EDGE_ACTIVE_COLOR = "#2f7fd1";

const LINK_DISTANCE = 240;
const PADDING = 50;
const ISOLATED_GAP = 22;
const ISOLATED_ROW_GAP = 24;
const MAX_NAME = 24;
const MAX_SUB = 40;

let lastGraph = null;
let hovered = null;
let pinned = null;
// Positions survive re-renders, so editing the file or dragging a box does not rearrange the diagram.
const savedPositions = new Map();
const vscode = acquireVsCodeApi();

function truncate(text, max) {
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function describeChannel(info) {
    return info.aliases.length ? `${info.name} (${info.aliases.join(", ")})` : info.name;
}

function describeNetwork(network) {
    return `network ${network.name}${network.mime ? ` — ${network.mime}` : ""}`;
}

// Models are the nodes. Two models sharing a channel are joined by an edge; a channel shared by
// three or more models, or used by a single model, becomes a small channel node instead.
function buildModel(graph) {
    const byId = new Map(graph.nodes.map(n => [n.id, n]));
    const stackOf = new Map();
    (graph.stacks || []).forEach(s => s.models.forEach(id => stackOf.set(id, s)));
    const links = graph.links.filter(l => byId.has(l.source) && byId.has(l.target));
    const showStacks = (graph.stacks || []).length > 1;

    const models = graph.nodes.filter(n => n.type === "rect").map((m, i) => {
        const stack = stackOf.get(m.id);
        const meta = [showStacks && stack && stack.name && `stack ${stack.name}`, m.uid && `uid ${m.uid}`, m.arch, m.external && "external"]
            .filter(Boolean)
            .join(" · ");
        return {
            key: `m:${m.name}`,
            kind: "model",
            label: m.name,
            data: m,
            stack,
            color: model_colors[i % model_colors.length],
            channels: [],
            lines: [
                { text: truncate(m.name, MAX_NAME), cls: "strong", width: 8.4 },
                m.model && { text: truncate(m.model, MAX_SUB), cls: "sub", width: 6.6 },
                meta && { text: truncate(meta, MAX_SUB), cls: "meta", width: 6.2 },
            ].filter(Boolean),
        };
    });
    const modelById = new Map(models.map(n => [n.data.id, n]));
    const networks = graph.nodes.filter(n => n.type === "horizontal_rect");
    const channels = graph.nodes.filter(n => n.type !== "rect" && n.type !== "horizontal_rect");

    const hubs = [];
    const edges = [];
    const pairEdges = new Map();
    channels.forEach(c => {
        const channelLinks = links.filter(l => l.target === c.id);
        const members = [...new Set(channelLinks.map(l => modelById.get(l.source)).filter(Boolean))];
        const info = {
            name: c.name,
            aliases: [...new Set(channelLinks.map(l => l.alias).filter(Boolean))],
            networks: networks.filter(n => n.channel_name === c.name).map(n => ({ name: n.name, mime: n.mime_type })),
            members,
        };
        members.forEach(m => m.channels.push(info));

        if (members.length === 2) {
            const key = members.map(m => m.key).sort().join("|");
            let edge = pairEdges.get(key);
            if (!edge) {
                edge = { key: `e:${key}`, a: members[0], b: members[1], channels: [], hub: null };
                pairEdges.set(key, edge);
                edges.push(edge);
            }
            edge.channels.push(info);
        } else if (members.length > 0) {
            const hub = {
                key: `c:${c.name}`,
                kind: "hub",
                label: c.name,
                info,
                color: HUB_COLOR,
                lines: [
                    { text: truncate(c.name, MAX_NAME), cls: "strong", width: 8.4 },
                    info.aliases.length === 1 && { text: truncate(info.aliases[0], MAX_SUB), cls: "sub", width: 6.6 },
                ].filter(Boolean),
            };
            hubs.push(hub);
            members.forEach(m => edges.push({ key: `e:${hub.key}|${m.key}`, a: m, b: hub, channels: [info], hub }));
        }
    });

    const nodes = [...models, ...hubs];
    nodes.forEach(n => {
        n.degree = edges.filter(e => e.a === n || e.b === n).length;
        n.w = Math.max(n.kind === "hub" ? 96 : 150, Math.max(...n.lines.map(l => l.text.length * l.width)) + 28);
        n.h = 14 + 17 * n.lines.length;
    });
    return { nodes, edges };
}

// Connected nodes are placed by a force layout (kept where they already were), nodes
// without any connection go in rows below a divider.
function arrange(nodes, edges) {
    const connected = nodes.filter(n => n.degree > 0);
    const isolated = nodes.filter(n => n.degree === 0);

    const fresh = [];
    connected.forEach((n, i) => {
        const saved = savedPositions.get(n.key);
        if (saved) {
            n.x = saved.x;
            n.y = saved.y;
            n.fx = saved.x;
            n.fy = saved.y;
        } else {
            const angle = (i / connected.length) * 2 * Math.PI;
            n.x = Math.cos(angle) * 220;
            n.y = Math.sin(angle) * 220;
            fresh.push(n);
        }
    });
    if (fresh.length) {
        const simulation = d3.forceSimulation(connected)
            .force("link", d3.forceLink(edges.map(e => ({ source: e.a.key, target: e.b.key }))).id(d => d.key).distance(LINK_DISTANCE).strength(0.7))
            .force("charge", d3.forceManyBody().strength(-1400))
            .force("x", d3.forceX(0).strength(0.04))
            .force("y", d3.forceY(0).strength(0.05))
            .force("collide", d3.forceCollide(n => Math.max(n.w, n.h) / 2 + 26))
            .stop();
        for (let i = 0; i < 400; i++) {
            simulation.tick();
        }
        connected.forEach(n => { n.fx = null; n.fy = null; });
    }
    connected.forEach(n => savedPositions.set(n.key, { x: n.x, y: n.y }));

    if (!isolated.length) {
        return null;
    }
    const minX = connected.length ? d3.min(connected, n => n.x - n.w / 2) : 0;
    const maxX = connected.length ? d3.max(connected, n => n.x + n.w / 2) : 0;
    const rowWidth = Math.max(560, maxX - minX);
    const centerX = (minX + maxX) / 2;
    const dividerY = connected.length ? d3.max(connected, n => n.y + n.h / 2) + 70 : 0;

    const rows = [];
    let row = [];
    let used = 0;
    isolated.forEach(n => {
        if (row.length && used + ISOLATED_GAP + n.w > rowWidth) {
            rows.push(row);
            row = [];
            used = 0;
        }
        used += (row.length ? ISOLATED_GAP : 0) + n.w;
        row.push(n);
    });
    rows.push(row);
    let y = dividerY + 30;
    rows.forEach(r => {
        const total = d3.sum(r, n => n.w) + ISOLATED_GAP * (r.length - 1);
        let x = centerX - total / 2;
        const rowHeight = d3.max(r, n => n.h);
        r.forEach(n => {
            n.x = x + n.w / 2;
            n.y = y + rowHeight / 2;
            x += n.w + ISOLATED_GAP;
        });
        y += rowHeight + ISOLATED_ROW_GAP;
    });
    return { y: dividerY, minX: centerX - rowWidth / 2, maxX: centerX + rowWidth / 2, count: isolated.length };
}

// Where a line from the node's centre towards `toward` leaves the node's box.
function boxEdge(n, toward) {
    const dx = toward.x - n.x;
    const dy = toward.y - n.y;
    if (!dx && !dy) {
        return { x: n.x, y: n.y };
    }
    const s = Math.min(dx ? n.w / 2 / Math.abs(dx) : Infinity, dy ? n.h / 2 / Math.abs(dy) : Infinity);
    return { x: n.x + dx * s, y: n.y + dy * s };
}

function edgeGeometry(e) {
    const a = boxEdge(e.a, e.b);
    const b = boxEdge(e.b, e.a);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy) || 1;
    const bow = Math.min(22, length * 0.08);
    const cx = (a.x + b.x) / 2 - (dy / length) * bow;
    const cy = (a.y + b.y) / 2 + (dx / length) * bow;
    return { d: `M${a.x},${a.y} Q${cx},${cy} ${b.x},${b.y}`, labelX: (a.x + 2 * cx + b.x) / 4, labelY: (a.y + 2 * cy + b.y) / 4 };
}

function edgeLabel(e) {
    return e.channels.length === 1 ? truncate(e.channels[0].name, MAX_NAME) : `${e.channels.length} channels`;
}

function showDetails(focus) {
    const box = document.getElementById("details");
    box.replaceChildren();
    const add = (cls, text) => {
        const div = document.createElement("div");
        div.className = cls;
        div.textContent = text;
        box.appendChild(div);
    };
    if (!focus) {
        add("hint", "Hover or click a model, channel or connection to see what it is connected to. Drag a box to move it.");
        return;
    }
    const memberNames = info => info.members.map(m => m.label).join(", ");
    if (focus.type === "edge") {
        add("title", `${focus.item.a.label} ↔ ${focus.item.b.label}`);
        focus.item.channels.forEach(info => {
            add("row", `channel ${describeChannel(info)}`);
            info.networks.forEach(n => add("row", `  ${describeNetwork(n)}`));
        });
    } else if (focus.item.kind === "hub") {
        add("title", `channel ${describeChannel(focus.item.info)}`);
        add("row", `models: ${memberNames(focus.item.info)}`);
        focus.item.info.networks.forEach(n => add("row", describeNetwork(n)));
    } else {
        const m = focus.item;
        add("title", m.label);
        add("row", [m.data.model && `model ${m.data.model}`, m.data.uid && `uid ${m.data.uid}`, m.data.arch, m.data.external && "external"].filter(Boolean).join(" · "));
        if (!m.channels.length) {
            add("row", "no channels");
        }
        m.channels.forEach(info => {
            const others = info.members.filter(o => o !== m).map(o => o.label);
            add("row", `channel ${describeChannel(info)} ↔ ${others.length ? others.join(", ") : "(no other model)"}`);
            info.networks.forEach(n => add("row", `  ${describeNetwork(n)}`));
        });
    }
}

function plotTree(graph) {
    const { nodes, edges } = buildModel(graph);
    const svg = d3.select("svg");
    svg.selectAll("*").remove();
    if (!nodes.length) {
        showDetails(null);
        return;
    }
    const divider = arrange(nodes, edges);

    const minX = d3.min([...nodes.map(n => n.x - n.w / 2), divider ? divider.minX : Infinity]) - PADDING;
    const maxX = d3.max([...nodes.map(n => n.x + n.w / 2), divider ? divider.maxX : -Infinity]) + PADDING;
    const minY = d3.min(nodes, n => n.y - n.h / 2) - PADDING;
    const maxY = d3.max(nodes, n => n.y + n.h / 2) + PADDING;
    svg.attr("viewBox", `${minX} ${minY} ${maxX - minX} ${maxY - minY}`)
        .attr("width", maxX - minX)
        .attr("height", maxY - minY)
        .style("max-width", "100%")
        .style("height", "auto");

    if (divider) {
        svg.append("line")
            .attr("x1", divider.minX).attr("x2", divider.maxX)
            .attr("y1", divider.y).attr("y2", divider.y)
            .attr("stroke", "#c5cdd8").attr("stroke-dasharray", "6 6");
        svg.append("text")
            .attr("class", "divider-label")
            .attr("x", divider.minX).attr("y", divider.y + 18)
            .text(`${divider.count} model${divider.count === 1 ? "" : "s"} without channels`);
    }

    const edgeSel = svg.append("g").selectAll("g")
        .data(edges)
        .enter().append("g");
    edgeSel.append("path").attr("class", "line").attr("fill", "none").attr("stroke-linecap", "round");
    edgeSel.append("path").attr("class", "hit").attr("fill", "none").attr("stroke", "transparent").attr("stroke-width", 14).style("cursor", "pointer");
    edgeSel.filter(e => !e.hub).append("text").attr("class", "edge-label").attr("text-anchor", "middle").text(edgeLabel);

    const updateEdges = () => {
        edgeSel.each(function (e) {
            const geometry = edgeGeometry(e);
            const g = d3.select(this);
            g.selectAll("path").attr("d", geometry.d);
            g.select("text").attr("x", geometry.labelX).attr("y", geometry.labelY - 5);
        });
    };

    const nodeSel = svg.append("g").selectAll("g")
        .data(nodes)
        .enter().append("g")
        .attr("class", "node");
    const place = () => nodeSel.attr("transform", n => `translate(${n.x - n.w / 2}, ${n.y - n.h / 2})`);

    nodeSel.append("rect")
        .attr("width", n => n.w)
        .attr("height", n => n.h)
        .attr("rx", n => (n.kind === "hub" ? n.h / 2 : 9))
        .attr("fill", n => n.color)
        .attr("fill-opacity", n => (n.data && n.data.external ? 0.55 : 1))
        .attr("stroke", n => d3.color(n.color).darker(0.7))
        .attr("stroke-width", 1.3)
        .attr("stroke-dasharray", n => (n.data && n.data.external ? "5 3" : null));
    nodeSel.each(function (n) {
        const text = d3.select(this).append("text").attr("text-anchor", "middle");
        n.lines.forEach((line, i) => {
            text.append("tspan").attr("class", line.cls).attr("x", n.w / 2).attr("y", 22 + 16 * i).text(line.text);
        });
    });

    place();
    updateEdges();

    const resolve = focus => {
        if (!focus) {
            return null;
        }
        const item = focus.type === "edge" ? edges.find(e => e.key === focus.key) : nodes.find(n => n.key === focus.key);
        return item ? { type: focus.type === "edge" && item.hub ? "node" : focus.type, item: focus.type === "edge" && item.hub ? item.hub : item } : null;
    };

    // Everything connected to the focused model, channel hub or connection stays visible.
    const apply = () => {
        const focus = resolve(hovered) || resolve(pinned);
        const onNodes = new Set();
        const onEdges = new Set();
        if (focus && focus.type === "edge") {
            onEdges.add(focus.item);
            onNodes.add(focus.item.a);
            onNodes.add(focus.item.b);
        } else if (focus) {
            const hubs = new Set(focus.item.kind === "hub" ? [focus.item] : []);
            onNodes.add(focus.item);
            edges.filter(e => e.a === focus.item || e.b === focus.item).forEach(e => {
                onEdges.add(e);
                onNodes.add(e.a);
                onNodes.add(e.b);
                if (e.hub) {
                    hubs.add(e.hub);
                }
            });
            // A model also sees who else is on the channels it shares through a hub.
            edges.filter(e => e.hub && hubs.has(e.hub)).forEach(e => {
                onEdges.add(e);
                onNodes.add(e.a);
                onNodes.add(e.b);
            });
        }
        const dim = (set, item) => !focus || set.has(item);
        edgeSel.select("path.line")
            .attr("stroke", e => (focus && onEdges.has(e) ? EDGE_ACTIVE_COLOR : EDGE_COLOR))
            .attr("stroke-width", e => (1.8 + Math.min(3, (e.channels.length - 1) * 1.2)) * (focus && onEdges.has(e) ? 1.4 : 1))
            .attr("stroke-opacity", e => (dim(onEdges, e) ? 0.9 : 0.1));
        edgeSel.select("text").style("opacity", e => (dim(onEdges, e) ? 1 : 0.1));
        nodeSel.style("opacity", n => (dim(onNodes, n) ? 1 : 0.25));
        showDetails(focus);
    };

    const setHover = focus => { hovered = focus; apply(); };
    const togglePin = focus => {
        pinned = pinned && pinned.key === focus.key ? null : focus;
        apply();
    };
    edgeSel
        .on("mouseenter", (_event, e) => setHover({ type: "edge", key: e.key }))
        .on("mouseleave", () => setHover(null))
        .on("click", (event, e) => { event.stopPropagation(); togglePin({ type: "edge", key: e.key }); });
    nodeSel
        .on("mouseenter", (_event, n) => setHover({ type: "node", key: n.key }))
        .on("mouseleave", () => setHover(null))
        .on("click", (event, n) => { event.stopPropagation(); togglePin({ type: "node", key: n.key }); })
        .call(d3.drag().on("drag", (event, n) => {
            n.x = event.x;
            n.y = event.y;
            if (n.degree > 0) {
                savedPositions.set(n.key, { x: n.x, y: n.y });
            }
            place();
            updateEdges();
        }));
    svg.on("click", () => { pinned = null; apply(); });

    apply();
}

function renderGraph() {
    if (lastGraph) {
        plotTree(structuredClone(lastGraph));
    }
}

window.addEventListener("message", ({ data }) => {
    const banner = document.getElementById("error");
    if (data.type === "graph") {
        banner.style.display = "none";
        lastGraph = data.graph;
        renderGraph();
    } else if (data.type === "error") {
        // Keep the last good graph visible while the file has a syntax error.
        banner.textContent = data.message;
        banner.style.display = "block";
    }
});
showDetails(null);
vscode.postMessage({ type: "ready" });
