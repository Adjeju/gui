import type { DeviceFrame, DeviceInput } from '../../shared/device'

/** What the driver (iphone.ts) tells its helper process (iphone-helper.ts). */
export type ToHelper =
  /** Once, when the simulator has booted */
  | { do: 'start'; udid: string }
  | { do: 'input'; input: HelperInput }
  | { do: 'refresh' }
  | { do: 'screenshot'; id: number }

export type HelperInput = Extract<DeviceInput, { kind: 'touch' | 'text' }>

/** What the helper tells the driver. */
export type FromHelper =
  /** Xcode's frameworks and the native code loaded. */
  | { is: 'loaded' }
  /** The screen's size in device pixels, before the first frame */
  | { is: 'screen'; width: number; height: number }
  | { is: 'frame'; frame: Extract<DeviceFrame, { kind: 'h264' }> }
  | { is: 'picture'; id: number; png: Uint8Array | null }
  /** It can't go on: `detail` is for the log. */
  | { is: 'failed'; stage: 'load' | 'screen' | 'input'; detail: string }
