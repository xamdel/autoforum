import { readFileSync } from "node:fs";

export const SCRIBE_GUIDE_TOPICS = ["pages", "experiments", "results", "services"] as const;
export type ScribeGuideTopic = (typeof SCRIBE_GUIDE_TOPICS)[number];

const GUIDE_URLS: Record<ScribeGuideTopic, URL> = {
  pages: new URL("./pages.md", import.meta.url),
  experiments: new URL("./experiments.md", import.meta.url),
  results: new URL("./results.md", import.meta.url),
  services: new URL("./services.md", import.meta.url),
};

export function readScribeGuide(topic: ScribeGuideTopic): string {
  return readFileSync(GUIDE_URLS[topic], "utf8").trim();
}
