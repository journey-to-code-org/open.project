import { ChatCommands } from "../project/ChatCommands";
import { TrackerAccounts } from "../project/TrackerLinks";
import { GetSetUp } from "./GetSetUp";
import { Notifications } from "./Notifications";
import "../project/project.css";
import "./settings.css";

/** The signed-in person's own settings: things that follow you, not a project. */
export function SettingsPage() {
  return (
    <section className="settings-page">
      <h1 className="page-title" tabIndex={-1}>
        Your settings
      </h1>
      <GetSetUp />
      <Notifications />
      <ChatCommands />
      <TrackerAccounts />
    </section>
  );
}
