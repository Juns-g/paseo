import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHostOverview } from "./server/overview.js";
import { hostOverviewRpc } from "./shared/overview.js";

export default function contribute(server: PluginServerContext) {
  const overview = createHostOverview();
  server.handle(hostOverviewRpc, (_input, { paseo }) => overview.read(paseo));
  return () => {};
}
