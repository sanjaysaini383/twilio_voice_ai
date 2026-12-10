import pino from "pino";

const pretty = process.env.NODE_ENV !== "production" && process.stdout.isTTY;

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  ...(pretty
    ? {
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "HH:MM:ss.l", ignore: "pid,hostname" },
        },
      }
    : {}),
});

export type Logger = typeof logger;

/** Masks a phone number for logs and dashboards: +1555***4421 */
export function maskPhone(phone: string | undefined | null): string {
  if (!phone) return "unknown";
  const digits = phone.replace(/[^\d+]/g, "");
  if (digits.length <= 6) return digits;
  return `${digits.slice(0, 4)}***${digits.slice(-4)}`;
}
