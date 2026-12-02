// Calendar feeds: the personal iCalendar subscriptions. The types mirror the server's routes (C0 contract, apps/server
// calendar routes); this app does not import the server or core. The feed token appears only in the create response, so
// nothing here ever holds it except the one-time `url`.
import { path, request } from "./client";

/** One feed as the server lists it. There is no token and no token hash. */
export interface CalendarFeedView {
  id: string;
  label: string;
  /** "owner/name" repository references. */
  repos: string[];
  /** "owner/number" board references. */
  boards: string[];
  /** ISO time. */
  createdAt: string;
  /** ISO time. Changes when the feed is edited. */
  updatedAt: string;
}

/** The label and sources of a feed, as sent on create and on edit. */
export interface CalendarFeedInput {
  label: string;
  repos: string[];
  boards: string[];
}

export function listCalendarFeeds(): Promise<{ feeds: CalendarFeedView[] }> {
  return request("GET", "/api/calendar/feeds");
}

/** Creates a feed. `url` is the absolute feed address with the token; the server never shows it again. */
export function createCalendarFeed(input: CalendarFeedInput): Promise<{ feed: CalendarFeedView; url: string }> {
  return request("POST", "/api/calendar/feeds", input);
}

/** Changes a feed's label and sources. Its address does not change. */
export function updateCalendarFeed(id: string, input: CalendarFeedInput): Promise<{ feed: CalendarFeedView }> {
  return request("PUT", path("/api/calendar/feeds/:id", { id }), input);
}

/** Revokes a feed: its address answers 404 from then on. */
export function revokeCalendarFeed(id: string): Promise<void> {
  return request("DELETE", path("/api/calendar/feeds/:id", { id }));
}
