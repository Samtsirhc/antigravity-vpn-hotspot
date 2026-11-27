import React from "react";
import type { TrafficPoint } from "../types";
import { formatSpeed } from "../format";

interface TrafficChartProps {
  history: TrafficPoint[];
  currentUp: number;
  currentDown: number;
}

export const TrafficChart: React.FC<TrafficChartProps> = ({
  history,
  currentUp,
  currentDown,
}) => {
  const width = 460;
  const height = 116;
  const padX = 4;
  const padY = 10;

  // Pad to 60 slots so waveform scrolls smoothly right-to-left
  const slots = 60;
  const padded: TrafficPoint[] =
    history.length >= slots
      ? history.slice(-slots)
      : [
          ...Array.from({ length: slots - history.length }, () => ({ ts: 0, up: 0, down: 0 })),
          ...history,
        ];

  const maxVal = Math.max(
    64 * 1024, // 64 KB/s baseline floor so flatline stays clean at bottom
    ...padded.map((p) => Math.max(p.down, p.up))
  );

  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const toX = (i: number) => padX + (i / (slots - 1)) * innerW;
  const toY = (v: number) => padY + innerH - (Math.min(v, maxVal) / maxVal) * innerH;

  const downPoints = padded.map((p, i) => `${toX(i).toFixed(1)},${toY(p.down).toFixed(1)}`).join(" ");
  const upPoints = padded.map((p, i) => `${toX(i).toFixed(1)},${toY(p.up).toFixed(1)}`).join(" ");

  const downArea = `M ${toX(0).toFixed(1)},${(padY + innerH).toFixed(1)} L ${downPoints
    .split(" ")
    .join(" L ")} L ${toX(slots - 1).toFixed(1)},${(padY + innerH).toFixed(1)} Z`;
  const upArea = `M ${toX(0).toFixed(1)},${(padY + innerH).toFixed(1)} L ${upPoints
    .split(" ")
    .join(" L ")} L ${toX(slots - 1).toFixed(1)},${(padY + innerH).toFixed(1)} Z`;

  return (
    <div style={{ width: "100%", position: "relative" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          fontSize: 11,
          color: "var(--text-tertiary)",
          marginBottom: 4,
        }}
      >
        <span>60 秒实时速率波形</span>
        <span className="mono">峰值标尺: {formatSpeed(maxVal)}</span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{
          width: "100%",
          height: 116,
          display: "block",
          borderRadius: 8,
          background: "var(--bg-tertiary)",
        }}
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id="downGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#10b981" stopOpacity="0.34" />
            <stop offset="100%" stopColor="#10b981" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id="upGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6366f1" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#6366f1" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {/* Horizontal dashed reference lines */}
        {[0.25, 0.5, 0.75].map((ratio) => {
          const y = (padY + innerH * ratio).toFixed(1);
          return (
            <line
              key={ratio}
              x1={padX}
              x2={width - padX}
              y1={y}
              y2={y}
              stroke="currentColor"
              strokeOpacity="0.08"
              strokeDasharray="3 4"
            />
          );
        })}

        <path d={downArea} fill="url(#downGrad)" />
        <path d={upArea} fill="url(#upGrad)" />

        <polyline
          fill="none"
          stroke="#10b981"
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={downPoints}
        />
        <polyline
          fill="none"
          stroke="#6366f1"
          strokeWidth="1.75"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={upPoints}
        />
      </svg>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginTop: 6,
          fontSize: 11.5,
          color: "var(--text-secondary)",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 2, background: "#10b981", display: "inline-block" }} />
          下载 <strong className="mono">{formatSpeed(currentDown)}</strong>
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 2, background: "#6366f1", display: "inline-block" }} />
          上传 <strong className="mono">{formatSpeed(currentUp)}</strong>
        </span>
      </div>
    </div>
  );
};
