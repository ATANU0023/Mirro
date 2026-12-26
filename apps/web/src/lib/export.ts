import { jsPDF } from "jspdf";
import type { BoardObject } from "@mirro/shared";

function getBounds(objects: BoardObject[]) {
  if (objects.length === 0) {
    return { minX: 0, minY: 0, maxX: 800, maxY: 600 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const o of objects) {
    if (o.type === "connector" && o.x2 !== undefined && o.y2 !== undefined) {
      minX = Math.min(minX, o.x, o.x2);
      minY = Math.min(minY, o.y, o.y2);
      maxX = Math.max(maxX, o.x, o.x2);
      maxY = Math.max(maxY, o.y, o.y2);
    } else {
      minX = Math.min(minX, o.x);
      minY = Math.min(minY, o.y);
      maxX = Math.max(maxX, o.x + o.w);
      maxY = Math.max(maxY, o.y + o.h);
    }
  }
  const pad = 40;
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function exportBoardAsSVG(objects: BoardObject[], title: string) {
  const { minX, minY, maxX, maxY } = getBounds(objects);
  const w = Math.max(400, maxX - minX);
  const h = Math.max(300, maxY - minY);

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${minX} ${minY} ${w} ${h}">`,
    `<rect x="${minX}" y="${minY}" width="${w}" height="${h}" fill="#ffffff"/>`,
  ];

  for (const o of objects) {
    const fill = o.color || "#DBEAFE";
    const stroke = o.strokeColor || "#334155";
    if (o.type === "ellipse") {
      parts.push(
        `<ellipse cx="${o.x + o.w / 2}" cy="${o.y + o.h / 2}" rx="${o.w / 2}" ry="${o.h / 2}" fill="${fill}" stroke="${stroke}" stroke-width="2"/>`
      );
    } else if (o.type === "connector") {
      const x2 = o.x2 ?? o.x + o.w;
      const y2 = o.y2 ?? o.y + o.h;
      parts.push(
        `<line x1="${o.x}" y1="${o.y}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="2"/>`
      );
    } else if (o.type === "text") {
      parts.push(
        `<text x="${o.x}" y="${o.y + 20}" font-family="sans-serif" font-size="${o.fontSize ?? 16}" fill="#0f172a">${escapeXml(o.text || "")}</text>`
      );
    } else {
      const rx = o.type === "sticky" ? 4 : 8;
      parts.push(
        `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${o.type === "frame" ? 2 : 1.5}"/>`
      );
    }

    if (o.text && o.type !== "text" && o.type !== "connector") {
      const tx = o.type === "frame" ? o.x + 12 : o.x + 12;
      const ty = o.type === "frame" ? o.y + 24 : o.y + 28;
      parts.push(
        `<text x="${tx}" y="${ty}" font-family="sans-serif" font-size="14" fill="#0f172a">${escapeXml(o.text.slice(0, 80))}</text>`
      );
    }
  }

  parts.push("</svg>");
  const blob = new Blob([parts.join("\n")], { type: "image/svg+xml;charset=utf-8" });
  downloadBlob(blob, `${slugify(title)}.svg`);
}

export function exportBoardAsPNG(canvas: HTMLCanvasElement | null, title: string) {
  if (!canvas) return;
  canvas.toBlob((blob) => {
    if (blob) downloadBlob(blob, `${slugify(title)}.png`);
  }, "image/png");
}

export function exportBoardAsPDF(canvas: HTMLCanvasElement | null, title: string) {
  if (!canvas) return;
  const imgData = canvas.toDataURL("image/png");
  const pdf = new jsPDF({
    orientation: canvas.width >= canvas.height ? "landscape" : "portrait",
    unit: "px",
    format: [canvas.width, canvas.height],
  });
  pdf.addImage(imgData, "PNG", 0, 0, canvas.width, canvas.height);
  pdf.save(`${slugify(title)}.pdf`);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function slugify(s: string) {
  return (s || "mirro-board").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
