import type { CreateObjectInput } from "@mirro/shared";

export interface BoardTemplate {
  id: string;
  name: string;
  description: string;
  objects: CreateObjectInput[];
}

export const BOARD_TEMPLATES: BoardTemplate[] = [
  {
    id: "retro",
    name: "Sprint Retrospective",
    description: "What went well, what didn't, and action items",
    objects: [
      { type: "frame", x: 60, y: 60, w: 320, h: 440, text: "Went Well", color: "#F0FDF4", strokeColor: "#16A34A" },
      { type: "sticky", x: 90, y: 120, w: 240, h: 130, text: "Fast CRDT sync across tabs", color: "#BBF7D0" },
      { type: "sticky", x: 90, y: 270, w: 240, h: 130, text: "Zero merge conflicts", color: "#BBF7D0" },

      { type: "frame", x: 420, y: 60, w: 320, h: 440, text: "To Improve", color: "#FEF2F2", strokeColor: "#DC2626" },
      { type: "sticky", x: 450, y: 120, w: 240, h: 130, text: "Add more automated E2E tests", color: "#FECACA" },
      { type: "sticky", x: 450, y: 270, w: 240, h: 130, text: "Improve mobile touch pan", color: "#FECACA" },

      { type: "frame", x: 780, y: 60, w: 320, h: 440, text: "Action Items", color: "#EFF6FF", strokeColor: "#2563EB" },
      { type: "sticky", x: 810, y: 120, w: 240, h: 130, text: "Owner: Set up CI load test", color: "#BFDBFE" },
    ],
  },
  {
    id: "journey",
    name: "User Journey Map",
    description: "Stages from Discovery to Retention",
    objects: [
      { type: "frame", x: 60, y: 60, w: 260, h: 360, text: "1. Discovery", color: "#F8FAFC", strokeColor: "#475569" },
      { type: "sticky", x: 85, y: 120, w: 210, h: 110, text: "Lands on workspace dashboard", color: "#FEF08A" },
      { type: "sticky", x: 85, y: 250, w: 210, h: 110, text: "Clicks Create Board", color: "#BFDBFE" },

      { type: "frame", x: 350, y: 60, w: 260, h: 360, text: "2. Collaboration", color: "#F8FAFC", strokeColor: "#475569" },
      { type: "sticky", x: 375, y: 120, w: 210, h: 110, text: "Shares invite link with team", color: "#FEF08A" },
      { type: "sticky", x: 375, y: 250, w: 210, h: 110, text: "Co-edits stickies in real time", color: "#BBF7D0" },

      { type: "frame", x: 640, y: 60, w: 260, h: 360, text: "3. AI Synthesis", color: "#F8FAFC", strokeColor: "#475569" },
      { type: "sticky", x: 665, y: 120, w: 210, h: 110, text: "Clusters themes with AI", color: "#DDD6FE" },
      { type: "sticky", x: 665, y: 250, w: 210, h: 110, text: "Exports summary to PDF", color: "#DDD6FE" },
    ],
  },
];
