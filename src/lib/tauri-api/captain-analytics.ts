import { invoke } from "@tauri-apps/api/core";
import type { CaptainAnalytics, CaptainAnalyticsRequest } from "../captain-analytics.ts";

export function captainAnalytics(request: CaptainAnalyticsRequest): Promise<CaptainAnalytics> {
  return invoke("captain_analytics", { request });
}
