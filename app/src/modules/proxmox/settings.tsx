import { PveProvider } from "./data";
import { ProxmoxSettingsPanel } from "./Hosts";
import "./proxmox.css";

/** Settings › Proxmox, loaded only when an admin opens it. */
export default function ProxmoxSettings() {
  return (
    <PveProvider live={false}>
      <ProxmoxSettingsPanel />
    </PveProvider>
  );
}
