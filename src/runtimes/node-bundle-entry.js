import process from "node:process";
import { handleRequest as handleAppRequest } from "../app.js";
import { createSelfProvisioningHandler, wakeUpdatedServer } from "./node-bundle-provision.js";
import { createPublicUrlHandler } from "./node-public-url.js";

export const handleRequest = createSelfProvisioningHandler(createPublicUrlHandler(handleAppRequest));
export { BUILD_INFO } from "../core/build-info.js";
export { getSettings, dispatchNotifications } from "../core/settings.js";
export { triageEnvelope } from "../core/triage.js";

wakeUpdatedServer(process.env);
