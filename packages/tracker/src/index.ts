// Tracker integrations: Jira, Linear and the generic webhook bridge, as adapters into GitHub (ADR 0012). Public surface only.
export * from "./types";
export { parseTrackerRoutes, matchRoute } from "./routes";
export { categoryForStatusName, optionForCategory } from "./status";
export { LINK_CODE_TTL_MS, trackerLinkId, linkCommentText } from "./link";
export { createTracker } from "./runtime";
export { INBOUND_SINK, trackerInboundSink } from "./inbound";
export { TRACKER_SINK_PREFIX, trackerLinkSink, trackerLinkIdFromName } from "./sink";
export { createJiraAdapter, type JiraConfig } from "./jira";
export { createLinearAdapter, type LinearConfig } from "./linear";
export { createBridgeAdapter, checkBridgeOutboundUrl, type BridgeConfig } from "./bridge";
export * from "./oauth";
export { FROM_GITHUB_PREFIX, FROM_TRACKER_MARKER, bodyForGitHub, textForTracker } from "./comments";
