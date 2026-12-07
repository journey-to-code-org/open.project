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
      <Notifications />
    </section>
  );
}
