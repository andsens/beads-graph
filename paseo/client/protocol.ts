import { z } from "zod";
import { AnswerSchema, type ModelCatalog, type Session } from "../shared/contracts";

/** View ↔ host messages, docs/contracts.md section 4. */

export const SOURCE = "beads-graph";
export const VERSION = 1;

export const CAPABILITIES = ["open-session", "start-session", "send-message", "sessions", "reorder", "answer", "change-icon", "auto-archive"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export type ThemeMode = "light" | "dark";

export type HostMessage =
  | { type: "hello"; host: string; capabilities: Capability[] }
  | { type: "sessions"; sessions: Session[] }
  | { type: "placers"; placers: string[] }
  | { type: "focus"; nodeId: string }
  | { type: "theme"; mode: ThemeMode }
  | { type: "change-icon-result"; nodeId: string; ok: boolean; message: string }
  /** aim-fal.87: the models and efforts a start can pick from, with start-session. */
  | { type: "models"; catalog: ModelCatalog };

export type Envelope<M> = M & { source: typeof SOURCE; version: typeof VERSION };

const ViewMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("open-session"), sessionId: z.string().min(1) }),
  z.object({
    type: z.literal("start-session"),
    nodeId: z.string().min(1),
    /** aim-fal.87: the picked model (`provider/model`) and effort; without them the host's defaults. */
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("send-message"),
    sessionId: z.string().min(1),
    text: z.string().min(1),
  }),
  z.object({
    type: z.literal("reorder"),
    scope: z.string().min(1),
    level: z.enum(["all", "areas"]).optional(),
    steering: z.string().optional(),
    restructure: z.boolean().optional(),
  }),
  /** aim-fal.83.1: start an agent that archives finished work in a scope. */
  z.object({ type: z.literal("auto-archive"), scope: z.string().min(1) }),
  AnswerSchema.extend({ type: z.literal("answer") }),
  z.object({ type: z.literal("change-icon"), nodeId: z.string().min(1), text: z.string().trim().min(1) }),
]);
export type ViewMessage = z.infer<typeof ViewMessageSchema>;

const EnvelopeSchema = z.object({ source: z.literal(SOURCE), version: z.literal(VERSION) });

/**
 * A message from the view, or null for anything a receiver ignores: another source, an unknown
 * version, an unknown type, or a known type with bad fields.
 */
export function parseViewMessage(data: unknown): ViewMessage | null {
  if (!EnvelopeSchema.safeParse(data).success) return null;
  const parsed = ViewMessageSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

export function envelope<M extends HostMessage>(message: M): Envelope<M> {
  return { source: SOURCE, version: VERSION, ...message };
}

/** Light or dark from a theme's background colour (`#rgb` or `#rrggbb`); dark when unreadable. */
export function themeMode(background: string): ThemeMode {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(background.trim())?.[1];
  if (!hex) return "dark";
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.5 ? "light" : "dark";
}

/** The origin of an http(s) URL (`postMessage` needs it as the target), else null. */
export function originOf(url: string): string | null {
  const match = /^(https?):\/\/([^/?#@\s]+)(?:[/?#]|$)/i.exec(url.trim());
  if (!match) return null;
  const [, scheme, authority] = match;
  const host = authority!.toLowerCase().replace(scheme!.toLowerCase() === "https" ? /:443$/ : /:80$/, "");
  return `${scheme!.toLowerCase()}://${host}`;
}
