import type { DeviceStatus } from "../api.js";
import { deviceLabel } from "../describe.js";

/** Says of each device that an app uses whether it has it, or why not. Leads to the list where the user can change that. */
export function DeviceLabels({
    devices,
    unitId,
    onShowDevice,
}: {
    devices: DeviceStatus[];
    unitId: string;
    onShowDevice: (source: string) => void;
}) {
    return devices.map((device) => {
        const label = deviceLabel(device, unitId);
        return (
            label && (
                <button
                    type="button"
                    key={device.source}
                    className="device-label"
                    title={`${label}. Show in the inbox`}
                    onClick={() => onShowDevice(device.source)}
                >
                    {label}
                </button>
            )
        );
    });
}
